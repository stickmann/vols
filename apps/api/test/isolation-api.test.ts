import { inflateRawSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { withTenant } from "../src/db/client.js";
import { createDemoNetwork } from "../src/services/demo-network.js";
import { cableJournalRows } from "../src/services/documents/journal.js";
import { appDb, newTenant, ownerDb } from "./helpers.js";

/*
 * Изоляция операторов на уровне API: оператор Б, зная id объектов оператора А,
 * не может их прочитать, изменить, удалить или сослаться на них ни через один маршрут.
 *
 * Тест перечисляет все маршруты приложения: новый маршрут без проверки здесь
 * (или пометки, где он проверен) роняет тест — изоляцию нельзя забыть.
 * В конце сверяется отпечаток всех строк оператора А во всех таблицах: он не должен измениться.
 */

const app = appDb();
const owner = ownerDb();
const api = buildApp({ db: app.db, devTenantHeader: true });

type Demo = Awaited<ReturnType<typeof createDemoNetwork>>;
let A: string;
let B: string;
let a: Demo & {
  cables: string[];
  cableType: string;
  operation: string;
  connection: string;
  terminals: string[];
  models: string[];
};
let b: Demo & { cables: string[]; terminals: string[]; models: string[]; freeFiberEnds: string[] };
/** Все id оператора А из всех таблиц — их не должно быть ни в одном ответе оператору Б. */
let aIds: string[];

// Все маршруты приложения — собираются при регистрации.
const registered: string[] = [];
api.addHook("onRoute", (r) => {
  for (const m of [r.method].flat()) if (m !== "HEAD") registered.push(`${m} ${r.url}`);
});

const call = async (tenant: string, method: string, url: string, payload?: unknown) => {
  const res = await api.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { "x-tenant-id": tenant },
    payload: payload as never,
  });
  let body: unknown = undefined;
  try {
    body = res.body ? res.json() : undefined;
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, body, text: res.body };
};
const asB = (method: string, url: string, payload?: unknown) => call(B, method, url, payload);

/** Ответ не выдаёт ни одного объекта оператора А. */
const expectNoForeignIds = (text: string) => {
  const leaked = aIds.filter((id) => text.includes(id));
  expect(leaked).toEqual([]);
};

/** Чужой объект — как несуществующий: 404, без подробностей. */
const expectNotFound = (r: { status: number; text: string }) => {
  expect(r.status, r.text).toBe(404);
  expectNoForeignIds(r.text);
};

/** Ссылка на чужой объект в теле запроса отклонена (404 — не найден, 422 — нарушение связи). */
const expectRejected = (r: { status: number; text: string }) => {
  expect([404, 409, 422], r.text).toContain(r.status);
  expectNoForeignIds(r.text);
};

const expectOk = (r: { status: number; text: string }) => expect(r.status, r.text).toBeLessThan(300);

/** Отпечаток всех строк оператора по всем таблицам с tenant_id. */
async function fingerprint(tenantId: string) {
  const tables = await owner.db.execute<{ table_name: string }>(sql`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY table_name`);
  const out: Record<string, string> = {};
  for (const { table_name } of tables) {
    const [r] = await owner.db.execute<{ n: number; h: string | null }>(
      sql`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h
          FROM ${sql.identifier(table_name)} t WHERE t.tenant_id = ${tenantId}`,
    );
    out[table_name] = `${r!.n}:${r!.h ?? ""}`;
  }
  return out;
}

async function allIds(tenantId: string) {
  const tables = await owner.db.execute<{ table_name: string }>(sql`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.columns i ON i.table_name = c.table_name AND i.table_schema = c.table_schema AND i.column_name = 'id' AND i.data_type = 'uuid'
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'`);
  const ids: string[] = [];
  for (const { table_name } of tables) {
    const rows = await owner.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM ${sql.identifier(table_name)} WHERE tenant_id = ${tenantId}`,
    );
    ids.push(...rows.map((r) => r.id));
  }
  return ids;
}

const ownIds = (tenantId: string, query: ReturnType<typeof sql>) =>
  withTenant(app.db, { tenantId }, async (tx) => (await tx.execute<{ id: string }>(query)).map((r) => r.id));

async function buildTenant(tenantId: string) {
  const demo = await withTenant(app.db, { tenantId }, (tx) => createDemoNetwork(tx, tenantId));
  return {
    ...demo,
    cables: await ownIds(tenantId, sql`SELECT id FROM cables ORDER BY name`),
    terminals: await ownIds(tenantId, sql`SELECT id FROM terminals`),
    models: await ownIds(tenantId, sql`SELECT id FROM equipment_models WHERE kind = 'closure'`),
  };
}

let fpBefore: Record<string, string>;

beforeAll(async () => {
  A = await newTenant(app.db);
  B = await newTenant(app.db);

  const demoA = await buildTenant(A);
  // Свой тип кабеля, операция в корзине (удалённое место), соединение.
  const types = (await call(A, "GET", "/cable-types")).body as { id: string; name: string }[];
  const base = (await call(A, "GET", `/cable-types/${types.find((t) => t.name === "ОКСН 1×8")!.id}`)).body as Record<
    string,
    unknown
  >;
  const ct = await call(A, "POST", "/cable-types", { ...base, id: undefined, name: "Секретный кабель А" });
  expect(ct.status, ct.text).toBe(201);
  const extra = await call(A, "POST", "/sites", { kind: "pole", name: "Удалённая опора А", position: [49.2, 55.9] });
  const del = await call(A, "DELETE", `/sites/${(extra.body as { id: string }).id}?force=true`);
  expectOk(del);
  const [connection] = await ownIds(A, sql`SELECT id FROM connections LIMIT 1`);
  a = {
    ...demoA,
    cableType: (ct.body as { id: string }).id,
    operation: (del.body as { operationId: string }).operationId,
    connection: connection!,
  };

  const demoB = await buildTenant(B);
  b = {
    ...demoB,
    // Свободные концы волокон магистрали в муфте Б — для проверочных соединений.
    freeFiberEnds: await ownIds(
      B,
      sql`SELECT t.id FROM terminals t JOIN fibers f ON f.id = t.fiber_id
          WHERE f.span_id = ${demoB.spans.s1} AND t.fiber_side = 'b'
            AND NOT EXISTS (SELECT 1 FROM connections c WHERE t.id IN (c.a_terminal_id, c.b_terminal_id))
          ORDER BY f.number LIMIT 2`,
    ),
  };

  aIds = await allIds(A);
  expect(aIds.length).toBeGreaterThan(100);
  fpBefore = await fingerprint(A);
});

afterAll(async () => {
  await api.close();
  await app.close();
  await owner.close();
});

// ------------------------------------------------------------------ проверки по маршрутам

type Check = () => Promise<void>;
/**
 * Каждый маршрут API — проверка или ссылка на тест, где изоляция маршрута уже проверена.
 * Ключ — «МЕТОД путь», как его регистрирует Fastify.
 */
const checks: Record<string, Check | string> = {
  // --- вход и пользователи: свой механизм (сессии), проверено в auth.test.ts и signup.test.ts
  "POST /api/v1/auth/login": "auth.test.ts",
  "POST /api/v1/auth/login/2fa": "auth.test.ts",
  "GET /api/v1/auth/config": "без данных операторов",
  "POST /api/v1/auth/signup": "signup.test.ts",
  "POST /api/v1/auth/logout": "auth.test.ts",
  "GET /api/v1/auth/me": "auth.test.ts",
  "POST /api/v1/auth/verify/resend": "mail.test.ts",
  "POST /api/v1/auth/verify/:token": "mail.test.ts",
  "POST /api/v1/auth/forgot": "mail.test.ts",
  "POST /api/v1/auth/switch-tenant": "auth.test.ts «изоляция операторов»",
  "POST /api/v1/auth/password": "auth.test.ts",
  "POST /api/v1/auth/2fa/setup": "auth.test.ts",
  "POST /api/v1/auth/2fa/enable": "auth.test.ts",
  "POST /api/v1/auth/2fa/disable": "auth.test.ts",
  "GET /api/v1/auth/invites/:token": "auth.test.ts",
  "POST /api/v1/auth/invites/:token/accept": "auth.test.ts",
  "GET /api/v1/auth/reset/:token": "auth.test.ts",
  "POST /api/v1/auth/reset/:token": "auth.test.ts",
  "GET /api/v1/users": "auth.test.ts «изоляция операторов»",
  "POST /api/v1/invites": "auth.test.ts",
  "DELETE /api/v1/invites/:id": "auth.test.ts «изоляция операторов»",
  "PATCH /api/v1/members/:userId": "auth.test.ts",
  "DELETE /api/v1/members/:userId": "auth.test.ts",
  "POST /api/v1/members/:userId/reset-link": "auth.test.ts «изоляция операторов»",
  "PATCH /api/v1/tenant": "меняет только оператора сессии, id в запросе нет",

  // --- справочники
  "GET /api/v1/color-schemes": async () => expectNoForeignIds((await asB("GET", "/color-schemes")).text),
  "GET /api/v1/equipment-models": async () => expectNoForeignIds((await asB("GET", "/equipment-models")).text),
  "GET /api/v1/cable-types": async () => {
    const r = await asB("GET", "/cable-types");
    expectNoForeignIds(r.text);
    expect(r.text).not.toContain("Секретный кабель А");
  },
  "GET /api/v1/cable-types/:id": async () => expectNotFound(await asB("GET", `/cable-types/${a.cableType}`)),
  "POST /api/v1/cable-types": async () => {
    // Оператор в теле запроса игнорируется: тип создаётся у того, кто спрашивает.
    const base = (await call(A, "GET", `/cable-types/${a.cableType}`)).body as Record<string, unknown>;
    const r = await asB("POST", "/cable-types", { ...base, id: undefined, tenantId: A, name: "Тип Б" });
    expect(r.status, r.text).toBe(201);
    expect((await call(A, "GET", `/cable-types/${(r.body as { id: string }).id}`)).status).toBe(404);
  },
  "PUT /api/v1/cable-types/:id": async () => {
    const base = (await call(A, "GET", `/cable-types/${a.cableType}`)).body as Record<string, unknown>;
    expectNotFound(await asB("PUT", `/cable-types/${a.cableType}`, { ...base, name: "Взлом" }));
  },
  "DELETE /api/v1/cable-types/:id": async () => expectNotFound(await asB("DELETE", `/cable-types/${a.cableType}`)),

  // --- документы
  "GET /api/v1/equipment/:id/passport.pdf": async () =>
    expectNotFound(await asB("GET", `/equipment/${a.equipment.closure}/passport.pdf`)),
  "GET /api/v1/reports/cable-journal.pdf": async () => {
    expectOk(await asB("GET", "/reports/cable-journal.pdf"));
    // PDF сжат, поэтому проверяем данные, из которых он строится.
    const rows = await withTenant(app.db, { tenantId: B }, (tx) => cableJournalRows(tx));
    expectNoForeignIds(JSON.stringify(rows));
    expect(rows.length).toBeGreaterThan(0);
  },

  // --- экспорт: в выгрузке оператора Б нет ни одного объекта оператора А
  "GET /api/v1/export/network.geojson": async () => {
    const r = await asB("GET", "/export/network.geojson");
    expectOk(r);
    expectNoForeignIds(r.text);
    expect(r.text).toContain(b.sites.pop.id);
  },
  "GET /api/v1/export/network.kml": async () => {
    const r = await asB("GET", "/export/network.kml");
    expectOk(r);
    expectNoForeignIds(r.text);
    expect(r.text).not.toContain("Удалённая опора А");
  },
  "GET /api/v1/export/network.xlsx": async () => {
    // Книга сжата; проверяем по идентификаторам внутри распакованных листов.
    const res = await api.inject({ method: "GET", url: "/api/v1/export/network.xlsx", headers: { "x-tenant-id": B } });
    expect(res.statusCode).toBe(200);
    const text = unzipText(res.rawPayload);
    expectNoForeignIds(text);
    expect(text).toContain(b.sites.pop.id);
  },

  // --- импорт: разбор файла не читает базу; точки и линии привязываются только к своим местам
  "POST /api/v1/import/parse": "разбор файла без обращения к базе",
  "POST /api/v1/import/apply": async () => {
    // Точка ровно в месте оператора А и линия между двумя его местами.
    const at = async (id: string) => {
      const [r] = await owner.db.execute<{ x: number; y: number }>(
        sql`SELECT ST_X(geom) AS x, ST_Y(geom) AS y FROM sites WHERE id = ${id}`,
      );
      return [r!.x, r!.y];
    };
    const p1 = await at(a.sites.p1.id);
    const p2 = await at(a.sites.p2.id);
    // Оператор без своей сети: у Б демо-сеть в тех же координатах, и совпадение с его местами законно.
    const C = await newTenant(app.db);
    const r = await call(C, "POST", "/import/apply", {
      source: "чужие координаты",
      points: [{ kind: "pole", position: p1 }],
      lines: [{ kind: "aerial", coordinates: [p1, p2] }],
    });
    expect(r.status, r.text).toBe(201);
    // Своих мест в этих координатах нет — точка создаёт новое место, а не совпадает с местом А.
    expect(r.body).toMatchObject({ sitesCreated: 1, sitesMatched: 0, endpointSites: 1, routesCreated: 1 });
    expectNoForeignIds(r.text);
  },

  // --- импорт таблиц: id и названия объектов А не находятся, обновить чужое по id нельзя
  "POST /api/v1/import/table/parse": "разбор файла без обращения к базе",
  "POST /api/v1/import/table/check": async () => {
    const r = await asB("POST", "/import/table/check", foreignTable());
    expectOk(r);
    expectNoForeignIds(JSON.stringify((r.body as { sheets: unknown }).sheets));
    expect((r.body as { rows: { message: string }[] }).rows.map((x) => x.message)).toEqual([
      "Нет координат",
      expect.stringMatching(/^Начало «[0-9a-f-]{36}» не найдено$/),
      expect.stringMatching(/^Корпус «[0-9a-f-]{36}» не найден$/),
    ]);
  },
  "POST /api/v1/import/table/apply": async () => {
    const r = await asB("POST", "/import/table/apply", foreignTable());
    expect(r.status, r.text).toBe(201);
    expect((r.body as { sheets: { created: number; updated: number }[] }).sheets.map((x) => x.created + x.updated)).toEqual([
      0, 0, 0,
    ]);
  },

  // --- корзина
  "GET /api/v1/operations": async () => expectNoForeignIds((await asB("GET", "/operations")).text),
  "POST /api/v1/operations/:id/undo": async () => expectNotFound(await asB("POST", `/operations/${a.operation}/undo`)),

  // --- последствия удаления
  "GET /api/v1/sites/:id/impact": async () => expectNotFound(await asB("GET", `/sites/${a.sites.p2.id}/impact`)),
  "GET /api/v1/routes/:id/impact": async () => expectNotFound(await asB("GET", `/routes/${await aRoute()}/impact`)),
  "GET /api/v1/cables/:id/impact": async () => expectNotFound(await asB("GET", `/cables/${a.cables[0]}/impact`)),
  "GET /api/v1/equipment/:id/impact": async () => expectNotFound(await asB("GET", `/equipment/${a.equipment.closure}/impact`)),

  // --- сеть
  "GET /api/v1/network": async () => {
    const r = await asB("GET", "/network");
    expectOk(r);
    expectNoForeignIds(r.text);
  },
  "POST /api/v1/routing/path": async () => {
    expectOk(await asB("POST", "/routing/path", { fromSiteId: b.sites.pop.id, toSiteId: b.sites.p4.id }));
    expectRejected(await asB("POST", "/routing/path", { fromSiteId: a.sites.pop.id, toSiteId: a.sites.p4.id }));
    expectRejected(await asB("POST", "/routing/path", { fromSiteId: b.sites.pop.id, toSiteId: a.sites.p4.id }));
  },
  "GET /api/v1/search": async () => {
    for (const q of ["Оп", "Муфта", "Узел", "Магистраль", "Удалённая", "Секретный"]) {
      const r = await asB("GET", `/search?q=${encodeURIComponent(q)}`);
      expectOk(r);
      expectNoForeignIds(r.text);
    }
  },

  // места
  "GET /api/v1/sites/:id": async () => expectNotFound(await asB("GET", `/sites/${a.sites.p2.id}`)),
  "POST /api/v1/sites": async () => {
    const r = await asB("POST", "/sites", { kind: "pole", name: "Опора Б", position: [49, 55], tenantId: A });
    expect(r.status).toBe(201);
    expect((await call(A, "GET", `/sites/${(r.body as { id: string }).id}`)).status).toBe(404);
  },
  "PATCH /api/v1/sites/:id": async () =>
    expectNotFound(await asB("PATCH", `/sites/${a.sites.p2.id}`, { name: "Взлом", position: [0, 0] })),
  "DELETE /api/v1/sites/:id": async () => {
    expectNotFound(await asB("DELETE", `/sites/${a.sites.p3.id}`));
    expectNotFound(await asB("DELETE", `/sites/${a.sites.p3.id}?force=true`));
  },

  // трассы
  "GET /api/v1/routes/:id": async () => expectNotFound(await asB("GET", `/routes/${await aRoute()}`)),
  "POST /api/v1/routes": async () => {
    const body = (from: string, to: string) => ({
      kind: "aerial",
      fromSiteId: from,
      toSiteId: to,
      coordinates: [
        [49, 55],
        [49.001, 55],
      ],
    });
    expectOk(await asB("POST", "/routes", body(b.sites.p1.id, b.sites.p3.id)));
    expectRejected(await asB("POST", "/routes", body(a.sites.p1.id, a.sites.p3.id)));
    expectRejected(await asB("POST", "/routes", body(b.sites.p1.id, a.sites.p3.id)));
  },
  "PATCH /api/v1/routes/:id": async () => expectNotFound(await asB("PATCH", `/routes/${await aRoute()}`, { name: "Взлом" })),
  "DELETE /api/v1/routes/:id": async () => {
    const r = await aRoute();
    expectNotFound(await asB("DELETE", `/routes/${r}`));
    expectNotFound(await asB("DELETE", `/routes/${r}?force=true`));
  },

  // оборудование
  "GET /api/v1/equipment": async () => expectNoForeignIds((await asB("GET", "/equipment")).text),
  "POST /api/v1/equipment": async () => {
    expectOk(await asB("POST", "/equipment", { siteId: b.sites.p3.id, modelId: b.models[0] }));
    expectRejected(await asB("POST", "/equipment", { siteId: a.sites.p3.id, modelId: b.models[0] }));
    expectRejected(await asB("POST", "/equipment", { siteId: b.sites.p3.id, modelId: a.models[0] }));
    // Сплиттер внутрь чужой муфты.
    const splitter = await ownIds(B, sql`SELECT id FROM equipment_models WHERE kind = 'splitter' LIMIT 1`);
    expectRejected(
      await asB("POST", "/equipment", { siteId: b.sites.p2.id, modelId: splitter[0], parentId: a.equipment.closure }),
    );
  },
  "PATCH /api/v1/equipment/:id": async () =>
    expectNotFound(await asB("PATCH", `/equipment/${a.equipment.closure}`, { name: "Взлом" })),
  "DELETE /api/v1/equipment/:id": async () => {
    expectNotFound(await asB("DELETE", `/equipment/${a.equipment.box}`));
    expectNotFound(await asB("DELETE", `/equipment/${a.equipment.box}?force=true`));
  },

  // кабели
  "GET /api/v1/cables/:id": async () => expectNotFound(await asB("GET", `/cables/${a.cables[0]}`)),
  "POST /api/v1/cables": async () => {
    const typeB = ((await asB("GET", "/cable-types")).body as { id: string; name: string }[]).find(
      (t) => t.name === "ОКСН 1×8",
    )!.id;
    const ok = { cableTypeId: typeB, siteIds: [b.sites.pop.id, b.sites.p1.id] };
    expectOk(await asB("POST", "/cables", ok));
    expectRejected(await asB("POST", "/cables", { ...ok, cableTypeId: a.cableType }));
    expectRejected(await asB("POST", "/cables", { ...ok, siteIds: [a.sites.pop.id, a.sites.p1.id] }));
    expectRejected(await asB("POST", "/cables", { ...ok, fromEquipmentId: a.equipment.odf }));
    expectRejected(await asB("POST", "/cables", { ...ok, slacks: [{ siteId: a.sites.p1.id, lengthM: 5 }] }));
  },
  "PATCH /api/v1/cables/:id": async () => expectNotFound(await asB("PATCH", `/cables/${a.cables[0]}`, { name: "Взлом" })),
  "DELETE /api/v1/cables/:id": async () => {
    expectNotFound(await asB("DELETE", `/cables/${a.cables[0]}`));
    expectNotFound(await asB("DELETE", `/cables/${a.cables[0]}?force=true`));
  },

  // --- разварка
  "GET /api/v1/equipment/:id/splicing": async () =>
    expectNotFound(await asB("GET", `/equipment/${a.equipment.closure}/splicing`)),
  "POST /api/v1/equipment/:id/cables": async () => {
    expectNotFound(await asB("POST", `/equipment/${a.equipment.closure}/cables`, { spanId: a.spans.s1 }));
    expectRejected(await asB("POST", `/equipment/${b.equipment.closure}/cables`, { spanId: a.spans.s1 }));
  },
  "DELETE /api/v1/equipment/:id/cables/:spanId": async () => {
    expectNotFound(await asB("DELETE", `/equipment/${a.equipment.closure}/cables/${a.spans.s2}?force=true`));
    expectRejected(await asB("DELETE", `/equipment/${b.equipment.closure}/cables/${a.spans.s2}?force=true`));
  },
  "POST /api/v1/equipment/:id/clear-splicing": async () =>
    expectNotFound(await asB("POST", `/equipment/${a.equipment.closure}/clear-splicing`, { restoreThrough: false })),
  "POST /api/v1/connections": async () => {
    const [x, y] = await aFreeFiberEnds();
    const [bx] = b.freeFiberEnds;
    expectRejected(await asB("POST", "/connections", { equipmentId: a.equipment.closure, aTerminalId: x, bTerminalId: y }));
    expectRejected(await asB("POST", "/connections", { equipmentId: b.equipment.closure, aTerminalId: x, bTerminalId: y }));
    expectRejected(await asB("POST", "/connections", { equipmentId: b.equipment.closure, aTerminalId: bx, bTerminalId: y }));
  },
  "POST /api/v1/connections/batch": async () => {
    const [x, y] = await aFreeFiberEnds();
    const [bx] = b.freeFiberEnds;
    expectRejected(
      await asB("POST", "/connections/batch", { equipmentId: a.equipment.closure, pairs: [{ aTerminalId: x, bTerminalId: y }] }),
    );
    expectRejected(
      await asB("POST", "/connections/batch", { equipmentId: b.equipment.closure, pairs: [{ aTerminalId: bx, bTerminalId: y }] }),
    );
  },
  "PATCH /api/v1/connections/:id": async () => expectNotFound(await asB("PATCH", `/connections/${a.connection}`, { lossDb: 9 })),
  "DELETE /api/v1/connections/:id": async () => expectNotFound(await asB("DELETE", `/connections/${a.connection}`)),

  // --- трассировка
  "POST /api/v1/trace": async () => {
    expectOk(await asB("POST", "/trace", { terminalId: b.terminals[0] }));
    expectNotFound(await asB("POST", "/trace", { terminalId: a.terminals[0] }));
  },
  "POST /api/v1/trace/locate": async () => {
    expectRejected(
      await asB("POST", "/trace/locate", { terminalId: a.terminals[0], leafTerminalId: a.terminals[1], distanceM: 100 }),
    );
    expectRejected(
      await asB("POST", "/trace/locate", { terminalId: b.terminals[0], leafTerminalId: a.terminals[1], distanceM: 100 }),
    );
  },
};

const aRoute = async () => (await ownIds(A, sql`SELECT id FROM routes ORDER BY id LIMIT 1`))[0]!;
const aFreeFiberEnds = () =>
  ownIds(
    A,
    sql`SELECT t.id FROM terminals t JOIN fibers f ON f.id = t.fiber_id
        WHERE f.span_id = ${a.spans.s1} AND t.fiber_side = 'b'
          AND NOT EXISTS (SELECT 1 FROM connections c WHERE t.id IN (c.a_terminal_id, c.b_terminal_id))
        ORDER BY f.number LIMIT 2`,
  );

describe("изоляция операторов в API", () => {
  it("у каждого маршрута API есть проверка изоляции", async () => {
    await api.ready();
    const missing = registered.filter((r) => !(r in checks));
    const stale = Object.keys(checks).filter((k) => !registered.includes(k));
    expect(missing, "добавьте маршрут в checks этого теста").toEqual([]);
    expect(stale, "маршрута больше нет — уберите его из checks").toEqual([]);
  });

  for (const [route, check] of Object.entries(checks)) {
    if (typeof check === "string") continue;
    it(route, check);
  }

  it("данные оператора А не изменились ни в одной таблице", async () => {
    expect(await fingerprint(A)).toEqual(fpBefore);
  });

  it("оператор А по-прежнему может работать со своими данными", async () => {
    expectOk(await call(A, "GET", `/equipment/${a.equipment.closure}/splicing`));
    expectOk(await call(A, "POST", "/trace", { terminalId: a.terminals[0] }));
    expectOk(await call(A, "POST", `/operations/${a.operation}/undo`));
  });
});

/** Весь текст из ZIP (листы книги Excel). */
function unzipText(buf: Buffer): string {
  let p = 0;
  let out = "";
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const size = buf.readUInt32LE(p + 18);
    const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
    const raw = buf.subarray(start, start + size);
    out += (buf.readUInt16LE(p + 8) === 8 ? inflateRawSync(raw) : raw).toString("utf8");
    p = start + size;
  }
  return out;
}

/** Таблица от имени Б со ссылками на объекты А: «обновить» место А по id и кабель от места А. */
function foreignTable() {
  return {
    source: "чужие id",
    sheets: [
      { name: "Места", target: "sites", mapping: { id: 0, name: 1 }, rows: [[a.sites.p1.id, "Взлом"]] },
      {
        name: "Кабели",
        target: "cables",
        mapping: { type: 0, from: 1, to: 2 },
        rows: [["ОКСН 1×8", a.sites.pop.id, a.sites.p1.id]],
      },
      {
        name: "Соединения",
        target: "connections",
        mapping: { container: 0, a: 1, b: 2 },
        rows: [[a.equipment.closure, "Магистраль УС1–М1 · мод. 1 · вол. 2", "Сплиттер 1:8 · выход 1"]],
      },
    ],
  };
}
