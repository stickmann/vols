import { suggestMapping, type TableApply, type TableParseResult, type TableReport } from "@vols/shared";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { withTenant } from "../src/db/client.js";
import { createDemoNetwork } from "../src/services/demo-network.js";
import { xlsx } from "../src/services/export/xlsx.js";
import { readCsv } from "../src/services/import/table-read.js";
import { appDb, newTenant } from "./helpers.js";

const db = appDb();
const api = buildApp({ db: db.db, devTenantHeader: true });
afterAll(async () => {
  await api.close();
  await db.close();
});

const parse = async (tenant: string, file: Buffer, filename: string) => {
  const res = await api.inject({
    method: "POST",
    url: `/api/v1/import/table/parse?filename=${encodeURIComponent(filename)}`,
    headers: { "x-tenant-id": tenant, "content-type": "application/octet-stream" },
    payload: file,
  });
  return { status: res.statusCode, body: res.json() as TableParseResult & { error?: string } };
};
const send = async (tenant: string, mode: "check" | "apply", body: TableApply) => {
  const res = await api.inject({
    method: "POST",
    url: `/api/v1/import/table/${mode}`,
    headers: { "x-tenant-id": tenant },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as TableReport & { error?: string } };
};
/** План из разбора: все листы с распознанной целью, как предложено. */
const plan = (p: TableParseResult, source = "test.xlsx"): TableApply => ({
  source,
  status: "planned",
  sheets: p.sheets.filter((s) => s.target).map((s) => ({ name: s.name, target: s.target!, mapping: s.mapping, rows: s.rows })),
});
const counts = (tenant: string) =>
  withTenant(db.db, { tenantId: tenant }, async (tx) => {
    const [r] = await tx.execute<Record<string, number>>(sql`
      SELECT (SELECT count(*)::int FROM sites) AS sites, (SELECT count(*)::int FROM routes) AS routes,
             (SELECT count(*)::int FROM equipment) AS equipment, (SELECT count(*)::int FROM cables) AS cables,
             (SELECT count(*)::int FROM fibers) AS fibers, (SELECT count(*)::int FROM connections) AS connections`);
    return r!;
  });

const exportXlsx = async (tenant: string) =>
  (await api.inject({ method: "GET", url: "/api/v1/export/network.xlsx", headers: { "x-tenant-id": tenant } })).rawPayload;
/** Лист «Соединения» нашей выгрузки — как его прочитает импорт. */
const connectionSheet = async (tenant: string) =>
  (await parse(tenant, await exportXlsx(tenant), "x.xlsx")).body.sheets.find((s) => s.name === "Соединения")!.rows;

describe("распознавание колонок", () => {
  it("заголовки нашей выгрузки и чужих таблиц", () => {
    expect(
      suggestMapping("cables", [
        "Кабель",
        "Марка",
        "Начало: место",
        "Начало: оборудование",
        "Конец: место",
        "Конец: оборудование",
      ]),
    ).toEqual({
      name: 0,
      type: 1,
      from: 2,
      fromEquipment: 3,
      to: 4,
      toEquipment: 5,
    });
    expect(suggestMapping("sites", ["№ опоры", "Наименование", "Широта, °", "Долгота, °", "Тип"])).toMatchObject({
      name: 1,
      lat: 2,
      lng: 3,
      kind: 4,
    });
  });

  it("CSV в Windows-1251 с точкой с запятой и кавычками", () => {
    const text = 'Наименование;Широта;Долгота;Примечание\r\n"Оп. ""Н-1""";55,7975;49,1150;"две\nстроки"\r\n;;;\r\n';
    const buf = Buffer.from(new Uint8Array([...text].map((ch) => cp1251(ch))));
    const s = readCsv(buf, "опоры");
    expect(s.rows).toEqual([
      ["Наименование", "Широта", "Долгота", "Примечание"],
      ['Оп. "Н-1"', "55,7975", "49,1150", "две\nстроки"],
    ]);
  });
});

describe("Excel: выгрузка → импорт", () => {
  it("переносит места, трассы, оборудование и кабели в другого оператора", async () => {
    const a = await newTenant(db.db);
    const b = await newTenant(db.db);
    await withTenant(db.db, { tenantId: a }, (tx) => createDemoNetwork(tx, a));
    const file = (await api.inject({ method: "GET", url: "/api/v1/export/network.xlsx", headers: { "x-tenant-id": a } }))
      .rawPayload;

    const p = (await parse(b, file, "Сеть.xlsx")).body;
    expect(p.format).toBe("xlsx");
    expect(p.sheets.map((s) => [s.name, s.target])).toEqual([
      ["Места", "sites"],
      ["Трассы", "routes"],
      ["Оборудование", "equipment"],
      ["Кабели", "cables"],
      ["Соединения", "connections"],
    ]);
    expect(p.sheets[0]!.mapping).toMatchObject({ kind: 0, name: 1, address: 2, status: 3, lat: 4, lng: 5, notes: 7, id: 8 });

    // Проверка ничего не пишет.
    const check = await send(b, "check", plan(p));
    expect(check.status, JSON.stringify(check.body)).toBe(200);
    expect(check.body.rows).toEqual([]);
    expect(check.body.sheets.map((s) => [s.target, s.created, s.errors])).toEqual([
      ["sites", 5, 0],
      ["routes", 4, 0],
      ["equipment", 5, 0],
      ["cables", 2, 0],
      ["connections", 19, 0],
    ]);
    expect(await counts(b)).toMatchObject({ sites: 0, routes: 0, equipment: 0, cables: 0 });

    const r = await send(b, "apply", plan(p));
    expect(r.status).toBe(201);
    expect(r.body.operationId).toBeTruthy();
    expect(await counts(b)).toEqual(await counts(a));

    // Кабели легли по тем же местам и с тем же оборудованием на концах.
    const ends = (t: string) =>
      withTenant(db.db, { tenantId: t }, (tx) =>
        tx.execute(sql`
          SELECT c.name, t.name AS type, fs.name AS fs, fe.name AS fe, ts.name AS ts, te.name AS te, c.status,
                 (SELECT count(*)::int FROM span_routes x WHERE x.span_id = sp.id) AS hops
          FROM cables c JOIN cable_types t ON t.id = c.cable_type_id JOIN cable_spans sp ON sp.cable_id = c.id
          JOIN sites fs ON fs.id = sp.from_site_id JOIN sites ts ON ts.id = sp.to_site_id
          LEFT JOIN equipment fe ON fe.id = sp.from_equipment_id LEFT JOIN equipment te ON te.id = sp.to_equipment_id
          ORDER BY c.name`),
      );
    expect(await ends(b)).toEqual(await ends(a));
    const nested = (t: string) =>
      withTenant(db.db, { tenantId: t }, (tx) =>
        tx.execute(
          sql`SELECT e.name, p.name AS parent FROM equipment e LEFT JOIN equipment p ON p.id = e.parent_id ORDER BY e.name`,
        ),
      );
    expect(await nested(b)).toEqual(await nested(a));
    expect(await connectionSheet(b)).toEqual(await connectionSheet(a));

    // Повторный импорт того же файла ничего не создаёт.
    const again = await send(b, "apply", plan(p));
    expect(again.body.sheets.map((s) => [s.created, s.skipped, s.errors])).toEqual([
      [0, 5, 0],
      [0, 4, 0],
      [0, 5, 0],
      [0, 2, 0],
      [0, 19, 0],
    ]);
    expect(await counts(b)).toEqual(await counts(a));

    // Отмена импорта убирает всё, включая волокна кабелей.
    const undo = await api.inject({
      method: "POST",
      url: `/api/v1/operations/${r.body.operationId}/undo`,
      headers: { "x-tenant-id": b },
    });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(await counts(b)).toEqual({ sites: 0, routes: 0, equipment: 0, cables: 0, fibers: 0, connections: 0 });
  });

  it("строка с id своего объекта обновляет его", async () => {
    const t = await newTenant(db.db);
    await withTenant(db.db, { tenantId: t }, (tx) => createDemoNetwork(tx, t));
    const file = (await api.inject({ method: "GET", url: "/api/v1/export/network.xlsx", headers: { "x-tenant-id": t } }))
      .rawPayload;
    const p = (await parse(t, file, "Сеть.xlsx")).body;
    const sites = p.sheets[0]!;
    const row = sites.rows.find((r) => r[1] === "Оп. 1")!;
    row[1] = "Опора 1 (переименована)";
    row[3] = "Выведено";
    const cables = p.sheets[3]!;
    cables.rows[0]![0] = "Магистраль новая";

    const r = await send(t, "apply", plan(p));
    expect(r.body.sheets[0]).toMatchObject({ created: 0, updated: 5, errors: 0 });
    expect(r.body.sheets[3]).toMatchObject({ created: 0, updated: 2, errors: 0 });
    expect(r.body.rows.filter((x) => x.status === "update")).toHaveLength(5 + 5 + 2);
    const [s] = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(sql`SELECT name, status FROM sites WHERE name LIKE 'Опора 1%'`),
    );
    expect(s).toEqual({ name: "Опора 1 (переименована)", status: "decommissioned" });
    const [c] = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM cables WHERE name = 'Магистраль новая'`),
    );
    expect(c).toEqual({ n: 1 });
  });
});

describe("Excel: чужая таблица с ошибками", () => {
  it("каждая строка проверяется отдельно, ошибки — с номером строки и причиной", async () => {
    const t = await newTenant(db.db);
    const book = xlsx([
      {
        name: "Опоры",
        columns: [{ header: "№" }, { header: "Тип" }, { header: "Координаты" }, { header: "Состояние" }],
        rows: [
          ["Оп. 1", "опора", "55.8000, 49.1000", "построена"],
          ["Оп. 2", "опора", "55.8000, 49.1010", ""],
          ["Оп. 3", "опора", "55.8000, 49.1020", ""],
          ["Оп. 4", "опора", "", ""], // нет координат
          ["Оп. 5", "опора", "55.8, 49.2", "сломана"], // неизвестный статус
          ["Дубль", "", "55.9, 49.3", ""],
          ["Дубль", "", "55.91, 49.31", ""],
          ["Узел", "узел связи", "55.8000, 49.0990", ""],
          ["Владивосток", "", "131.8855, 43.1155", ""], // перепутаны долгота и широта — исправится
        ],
      },
      {
        name: "Пролёты",
        columns: [{ header: "Откуда" }, { header: "Куда" }, { header: "Тип" }],
        rows: [
          ["Узел", "Оп. 1", "подвес"],
          ["Оп. 1", "Оп. 2", "подвес"],
          ["Оп. 2", "Оп. 3", "канализация"],
          ["Оп. 3", "Оп. 9", ""], // нет места
          ["Дубль", "Оп. 1", ""], // неоднозначно
        ],
      },
      {
        name: "Муфты",
        columns: [{ header: "Наименование" }, { header: "Модель" }, { header: "Место установки" }, { header: "Зав. номер" }],
        rows: [
          ["М-1", "Муфта МТОК-Л6 (до 96 сварок)", "Оп. 2", "SN-0001"],
          ["М-2", "Муфта-неизвестная", "Оп. 2", ""],
          ["Сплиттер", "plc 1:8", "Оп. 2", ""], // модель найдётся без учёта регистра и пробелов
        ],
      },
      {
        name: "Кабельный журнал",
        columns: [
          { header: "Кабель" },
          { header: "Марка" },
          { header: "Начало" },
          { header: "Конец" },
          { header: "Муфта конца" },
        ],
        rows: [
          ["К-1", "ОКСН 1x8", "Узел", "Оп. 3", ""],
          ["К-2", "ОКСН 1×8", "Узел", "Оп. 2", "М-1"],
          ["К-3", "Несуществующая", "Узел", "Оп. 2", ""],
          ["К-4", "ОКСН 1×8", "Узел", "Дубль", ""], // неоднозначно
          ["К-5", "ОКСН 1×8", "Оп. 1", "Оп. 2", "М-9"],
        ],
      },
    ]);

    const p = (await parse(t, book, "журнал.xlsx")).body;
    expect(p.sheets.map((s) => s.target)).toEqual(["sites", "routes", "equipment", "cables"]);
    expect(p.sheets[0]!.mapping).toMatchObject({ name: 0, kind: 1, coords: 2, status: 3 });
    expect(p.sheets[2]!.mapping).toMatchObject({ name: 0, model: 1, site: 2, serial: 3 });

    const r = await send(t, "apply", plan(p));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.sheets.map((s) => [s.name, s.created, s.errors])).toEqual([
      ["Опоры", 7, 2],
      ["Пролёты", 3, 2],
      ["Муфты", 2, 1],
      ["Кабельный журнал", 2, 3],
    ]);
    const errors = r.body.rows.filter((x) => x.status === "error").map((x) => `${x.sheet}:${x.row} ${x.message}`);
    expect(errors).toEqual([
      "0:5 Нет координат",
      expect.stringMatching(/^0:6 Неизвестный статус «сломана»/),
      "1:5 Место «до» «Оп. 9» не найдено",
      "1:6 Место «от»: несколько мест с названием «Дубль» — укажите id",
      "2:3 Модели «Муфта-неизвестная» нет в справочнике оборудования",
      "3:4 Марки «Несуществующая» нет в справочнике типов кабелей",
      "3:5 Конец: несколько мест с названием «Дубль» — укажите id",
      "3:6 Оборудование в конце «М-9» в этом месте не найдено",
    ]);

    const rows = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(sql`
        SELECT s.name, s.kind, s.status, round(ST_X(s.geom)::numeric, 3) AS lng FROM sites s WHERE s.name IN ('Оп. 1', 'Оп. 3', 'Узел', 'Владивосток') ORDER BY s.name`),
    );
    expect(rows).toEqual([
      { name: "Владивосток", kind: "point", status: "planned", lng: "131.886" },
      { name: "Оп. 1", kind: "pole", status: "built", lng: "49.100" },
      { name: "Оп. 3", kind: "pole", status: "planned", lng: "49.102" },
      { name: "Узел", kind: "pop", status: "planned", lng: "49.099" },
    ]);
    const [eq] = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(sql`SELECT serial FROM equipment WHERE name = 'М-1'`),
    );
    expect(eq).toEqual({ serial: "SN-0001" });
    // К-1 лёг по трём пролётам Узел → Оп. 1 → Оп. 2 → Оп. 3.
    const [k1] = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(
        sql`SELECT count(*)::int AS hops FROM span_routes x JOIN cable_spans sp ON sp.id = x.span_id JOIN cables c ON c.id = sp.cable_id WHERE c.name = 'К-1'`,
      ),
    );
    expect(k1).toEqual({ hops: 3 });
  });

  it("нет пути по трассам — ошибка строки; старый .xls — понятный отказ", async () => {
    const t = await newTenant(db.db);
    const book = xlsx([
      {
        name: "Места",
        columns: [{ header: "Название" }, { header: "Широта" }, { header: "Долгота" }],
        rows: [
          ["А", 55, 49],
          ["Б", 55, 49.01],
        ],
      },
      { name: "Кабели", columns: [{ header: "Марка" }, { header: "От" }, { header: "До" }], rows: [["ОКСН 1×8", "А", "Б"]] },
    ]);
    const p = (await parse(t, book, "a.xlsx")).body;
    const r = await send(t, "check", plan(p));
    expect(r.body.rows.map((x) => x.message)).toEqual(["Между «А» и «Б» нет пути по трассам"]);
    expect((await counts(t)).sites).toBe(0);

    const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    const bad = await parse(t, xls, "old.xls");
    expect(bad.status).toBe(422);
    expect(bad.body.error).toMatch(/\.xlsx/);
  });
});

describe("Excel: журнал разварки", () => {
  it("заводит транзитный кабель в новую муфту, режет сваренные волокна, номер волокна — в модуле", async () => {
    const t = await newTenant(db.db);
    await withTenant(db.db, { tenantId: t }, (tx) => createDemoNetwork(tx, t));
    const trunk = "Магистраль УС1–М1";
    const book = xlsx([
      {
        name: "Муфты",
        columns: [{ header: "Наименование" }, { header: "Модель" }, { header: "Место установки" }],
        rows: [["М-2", "Муфта МТОК-Л6 (до 96 сварок)", "Оп. 1"]],
      },
      {
        name: "Разварка М-2",
        columns: [
          "Муфта",
          "Кабель 1",
          "Модуль 1",
          "Волокно 1",
          "Кабель 2",
          "Модуль 2",
          "Волокно 2",
          "Затухание",
          "Кассета",
          "Дата",
        ].map((header) => ({ header })),
        rows: [
          ["М-2", `${trunk} → Узел связи №1`, 1, 2, `${trunk} → Оп. 2`, 2, 3, "0,05", 1, "12.03.2024"],
          ["М-2", trunk, 1, 4, `${trunk} → Оп. 2`, 1, 4, "", "", ""], // сторона не указана
          ["М-2", `${trunk} → Узел связи №1`, 1, 99, `${trunk} → Оп. 2`, 1, 5, "", "", ""], // нет волокна
          ["М-2", `${trunk} → Узел связи №1`, 1, 2, `${trunk} → Оп. 2`, 1, 6, "", "", ""], // уже сварено
          ["Муфта М-1", `${trunk}`, "", 3, "Сплиттер 1:8", "", "выход 2", "", "", ""], // выход сплиттера занят
          ["М-9", `${trunk}`, "", 3, `${trunk}`, "", 4, "", "", ""], // нет корпуса
        ],
      },
    ]);
    const p = (await parse(t, book, "разварка.xlsx")).body;
    expect(p.sheets.map((s) => s.target)).toEqual(["equipment", "connections"]);
    expect(p.sheets[1]!.mapping).toMatchObject({
      container: 0,
      aCable: 1,
      aModule: 2,
      aFiber: 3,
      bCable: 4,
      bModule: 5,
      bFiber: 6,
      loss: 7,
      tray: 8,
      date: 9,
    });

    const before = await counts(t);
    const r = await send(t, "apply", plan(p));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.sheets.map((s) => [s.created, s.errors])).toEqual([
      [1, 0],
      [1, 5],
    ]);
    expect(r.body.rows.map((x) => `${x.row} ${x.message}`)).toEqual([
      `3 Кабель «${trunk}» заведён в «М-2» с двух сторон — укажите сторону: «${trunk} → место»`,
      `4 В кабеле «${trunk}» нет волокна 99 в модуле 1`,
      `5 «${trunk} · мод. 1 · вол. 2» уже соединено с другой точкой`,
      "6 «Сплиттер 1:8 · выход 2» уже соединено с другой точкой",
      "7 Корпус «М-9» не найден",
    ]);

    const conns = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute<{ kind: string; n: number }>(sql`
        SELECT cn.kind, count(*)::int AS n FROM connections cn JOIN equipment e ON e.id = cn.equipment_id
        WHERE e.name = 'М-2' GROUP BY cn.kind ORDER BY cn.kind`),
    );
    // 32 волокна шли транзитом, два разрезаны и сварены между собой.
    expect(conns).toEqual([
      { kind: "fusion", n: 1 },
      { kind: "through", n: 30 },
    ]);
    const [splice] = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute(sql`
        SELECT fa.number AS a, fb.number AS b, cn.loss_db::float AS loss, cn.tray_no AS tray,
               to_char(cn.performed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date
        FROM connections cn
        JOIN terminals ta ON ta.id = cn.a_terminal_id JOIN fibers fa ON fa.id = ta.fiber_id
        JOIN terminals tb ON tb.id = cn.b_terminal_id JOIN fibers fb ON fb.id = tb.fiber_id
        WHERE cn.kind = 'fusion' AND cn.equipment_id = (SELECT id FROM equipment WHERE name = 'М-2')`),
    );
    expect(splice).toEqual({ a: 2, b: 11, loss: 0.05, tray: 1, date: "2024-03-12" });

    // Выгрузка с транзитом в муфте переносится к другому оператору без потерь: стороны подписаны.
    const sheet = await connectionSheet(t);
    expect(sheet.find((row) => row[1] === "М-2 (Муфта)")?.slice(3, 5)).toEqual([
      `${trunk} → Узел связи №1 · мод. 1 · вол. 2 (Оранжевый)`,
      `${trunk} → Оп. 2 · мод. 2 · вол. 11 (Зелёный)`,
    ]);
    const u = await newTenant(db.db);
    const copy = await send(u, "apply", plan((await parse(u, await exportXlsx(t), "x.xlsx")).body));
    expect(copy.body.rows.filter((x) => x.status === "error")).toEqual([]);
    expect(await connectionSheet(u)).toEqual(sheet);
    expect(await counts(u)).toEqual(await counts(t));

    // Отмена возвращает кабель целым: один пролёт, транзита нет.
    const undo = await api.inject({
      method: "POST",
      url: `/api/v1/operations/${r.body.operationId}/undo`,
      headers: { "x-tenant-id": t },
    });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(await counts(t)).toEqual(before);
  });
});

/** Символ → байт Windows-1251 (для теста хватает русских букв и ASCII). */
function cp1251(ch: string): number {
  const c = ch.charCodeAt(0);
  if (c < 128) return c;
  if (ch === "ё") return 0xb8;
  if (ch === "Ё") return 0xa8;
  if (c >= 0x410 && c <= 0x44f) return c - 0x410 + 0xc0;
  throw new Error(`нет в тесте: ${ch}`);
}
