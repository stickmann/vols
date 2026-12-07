import type { ImportApply, ImportParseResult, ImportResult } from "@vols/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { withTenant } from "../src/db/client.js";
import { createDemoNetwork } from "../src/services/demo-network.js";
import { zip } from "../src/services/export/xlsx.js";
import { parseImportFile } from "../src/services/import/parse.js";
import { parseXml } from "../src/services/import/xml.js";
import { appDb, newTenant } from "./helpers.js";

const db = appDb();
const api = buildApp({ db: db.db, devTenantHeader: true });
afterAll(async () => {
  await api.close();
  await db.close();
});

const parse = async (tenant: string, body: string | Buffer, filename = "file.kml") => {
  const res = await api.inject({
    method: "POST",
    url: `/api/v1/import/parse?filename=${encodeURIComponent(filename)}`,
    headers: { "x-tenant-id": tenant, "content-type": "application/octet-stream" },
    payload: typeof body === "string" ? Buffer.from(body) : body,
  });
  return { status: res.statusCode, body: res.json() as ImportParseResult & { error?: string } };
};

/** Все группы — с предложенными видами (как по умолчанию в интерфейсе). */
const planFrom = (p: ImportParseResult, opts: Partial<ImportApply> = {}): Partial<ImportApply> => ({
  source: "test.kml",
  points: p.points.map((x) => ({ ...x, kind: x.kind ?? (p.groups[x.g]!.suggestedKind as never) })),
  lines: p.lines.map((x) => ({ ...x, kind: x.kind ?? (p.groups[x.g]!.suggestedKind as never) })),
  ...opts,
});

const apply = async (tenant: string, plan: Partial<ImportApply>) => {
  const res = await api.inject({
    method: "POST",
    url: "/api/v1/import/apply",
    headers: { "x-tenant-id": tenant },
    payload: plan,
  });
  return { status: res.statusCode, body: res.json() as ImportResult & { error?: string } };
};

const count = (tenant: string) =>
  withTenant(db.db, { tenantId: tenant }, async (tx) => {
    const [r] = await tx.execute<{ sites: number; routes: number }>(
      sql`SELECT (SELECT count(*)::int FROM sites) AS sites, (SELECT count(*)::int FROM routes) AS routes`,
    );
    return r!;
  });

// Улица: 4 опоры через ~70 м, линия ВОЛС по ним одной ломаной, плюс ответвление к дому.
const POLES: [number, number][] = [
  [49.1, 55.8],
  [49.101, 55.8],
  [49.102, 55.8],
  [49.103, 55.8],
];
const KML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- выгружено из Google Earth -->
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
<Document><name>Мои метки.kml</name>
  <Folder><name>Сеть</name>
    <Folder><name>Опоры</name>
      ${POLES.map((p, i) => `<Placemark><name>Оп. ${i + 1}</name><Point><coordinates>${p[0]},${p[1]},0</coordinates></Point></Placemark>`).join("\n      ")}
    </Folder>
    <Folder><name>Дома</name>
      <Placemark><name><![CDATA[Дом <5>]]></name>
        <description><![CDATA[<b>Ленина 5</b><br/>2 подъезда &amp; подвал]]></description>
        <ExtendedData><Data name="Адрес"><value>ул. Ленина, 5</value></Data></ExtendedData>
        <Point><coordinates>49.1035,55.8005</coordinates></Point></Placemark>
    </Folder>
    <Folder><name>ВОЛС подвес</name>
      <Placemark><name>Магистраль</name><LineString><tessellate>1</tessellate><coordinates>
        ${POLES.map((p) => `${p[0]},${p[1]},0`).join(" ")}
      </coordinates></LineString></Placemark>
      <Placemark><name>Ввод</name><MultiGeometry>
        <LineString><coordinates>49.103,55.8 49.1035,55.8005</coordinates></LineString>
        <Polygon><outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,0</coordinates></LinearRing></outerBoundaryIs></Polygon>
      </MultiGeometry></Placemark>
    </Folder>
    <Folder><name>Канализация</name>
      <Placemark><name>Без мест на концах</name><LineString><coordinates>49.2,55.9 49.201,55.9 49.202,55.901</coordinates></LineString></Placemark>
      <Placemark><name>Сломанная</name><LineString><coordinates>abc,55</coordinates></LineString></Placemark>
    </Folder>
  </Folder>
</Document></kml>`;

describe("разбор XML", () => {
  it("сущности, CDATA, префиксы, комментарии; DOCTYPE не разворачивается", () => {
    const x = parseXml(
      `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "BOOM">]><kml:r a='1 &amp; 2'><!-- c --><b>&lt;&#1046;&#x416;&x;</b><c><![CDATA[<i>]]></c><d/></kml:r>`,
    );
    const r = x.children[0]!;
    expect(r.name).toBe("r");
    expect(r.attrs.a).toBe("1 & 2");
    expect(r.children.map((c) => c.name)).toEqual(["b", "c", "d"]);
    expect(r.children[0]!.text).toBe("<ЖЖ&x;");
    expect(r.children[1]!.text).toBe("<i>");
  });
});

describe("разбор файлов", () => {
  it("KML: группы по папкам, предложенные виды, адрес, описание, многоугольники пропущены", () => {
    const p = parseImportFile(Buffer.from(KML), "a.kml");
    expect(p.format).toBe("kml");
    expect(p.groups.map((g) => [g.label, g.geometry, g.count, g.suggestedKind])).toEqual([
      ["Сеть / Опоры", "point", 4, "pole"],
      ["Сеть / Дома", "point", 1, "building"],
      ["Сеть / ВОЛС подвес", "line", 2, "aerial"],
      ["Сеть / Канализация", "line", 1, "duct"],
    ]);
    const house = p.points.find((x) => x.name === "Дом <5>")!;
    expect(house.address).toBe("ул. Ленина, 5");
    expect(house.notes).toBe("Ленина 5\n2 подъезда & подвал");
    expect(p.lines[0]!.coordinates).toHaveLength(4);
    expect(p.skipped).toEqual({ polygons: 1, invalid: 1, other: 0 });
    expect(p.warnings.join(" ")).toMatch(/многоугольник/);
  });

  it("KMZ: KML внутри архива", () => {
    const kmz = zip([
      ["files/icon.png", Buffer.from([1, 2, 3])],
      ["doc.kml", Buffer.from(KML)],
    ]);
    const p = parseImportFile(kmz, "a.kmz");
    expect(p.format).toBe("kmz");
    expect(p.points).toHaveLength(5);
  });

  it("GeoJSON: группы по свойству, MultiLineString, координаты в метрах пересчитываются", () => {
    const p = parseImportFile(
      Buffer.from(
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { type: "Колодец", name: "К-1" },
              geometry: { type: "Point", coordinates: [5465000, 7520000] },
            },
            { type: "Feature", properties: { type: "Колодец" }, geometry: { type: "Point", coordinates: [49.1, 55.8] } },
            {
              type: "Feature",
              properties: { name: "Канал" },
              geometry: {
                type: "MultiLineString",
                coordinates: [
                  [
                    [49.1, 55.8],
                    [49.2, 55.8],
                  ],
                  [
                    [49.3, 55.8],
                    [49.4, 55.8],
                  ],
                ],
              },
            },
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [500, 99999999] } },
          ],
        }),
      ),
      "a.geojson",
    );
    expect(p.groups.map((g) => [g.label, g.count, g.suggestedKind])).toEqual([
      ["Колодец", 2, "manhole"],
      ["Линии", 2, "aerial"],
    ]);
    const k1 = p.points.find((x) => x.name === "К-1")!;
    expect(k1.position[0]).toBeCloseTo(49.093, 2);
    expect(k1.position[1]).toBeCloseTo(55.8, 1);
    expect(p.warnings.join(" ")).toMatch(/Web Mercator/);
    expect(p.skipped.invalid).toBe(1);
  });

  it("непонятный файл — понятная ошибка", async () => {
    const t = await newTenant(db.db);
    for (const body of ["просто текст", "{не json", '{"type":"Topology"}', ""]) {
      const r = await parse(t, body, "x.txt");
      expect(r.status).toBe(422);
      expect(r.body.error).toBeTruthy();
    }
    expect((await parse(t, zip([["a.txt", Buffer.from("x")]]), "a.kmz")).body.error).toMatch(/нет файла KML/);
  });
});

describe("применение импорта", () => {
  let t: string;
  let first: ImportResult;

  beforeAll(async () => {
    t = await newTenant(db.db);
  });

  it("опоры и дом — места, линия по опорам режется на пролёты, концы привязываются", async () => {
    const p = (await parse(t, KML)).body;
    const r = await apply(t, planFrom(p, { status: "built" }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    first = r.body;
    // 4 опоры + дом; у канализации нет мест на концах — создано 2 точки.
    expect(r.body).toMatchObject({ sitesCreated: 5, sitesMatched: 0, endpointSites: 2, routesDuplicate: 0, linesSkipped: 0 });
    // 3 пролёта магистрали + ввод + канализация.
    expect(r.body.routesCreated).toBe(5);
    expect(r.body.bbox![0]).toBeCloseTo(49.1, 5);

    const rows = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute<{ name: string; kind: string; status: string; from_name: string; to_name: string }>(sql`
        SELECT r.name, r.kind, r.status, f.name AS from_name, tt.name AS to_name
        FROM routes r JOIN sites f ON f.id = r.from_site_id JOIN sites tt ON tt.id = r.to_site_id ORDER BY f.name, r.name`),
    );
    const mag = rows.filter((x) => x.name === "Магистраль").map((x) => `${x.from_name}→${x.to_name}`);
    expect(mag).toEqual(["Оп. 1→Оп. 2", "Оп. 2→Оп. 3", "Оп. 3→Оп. 4"]);
    expect(rows.find((x) => x.name === "Ввод")).toMatchObject({
      from_name: "Оп. 4",
      to_name: "Дом <5>",
      kind: "aerial",
      status: "built",
    });
    expect(rows.find((x) => x.name === "Без мест на концах")!.kind).toBe("duct");

    const sites = await withTenant(db.db, { tenantId: t }, (tx) =>
      tx.execute<{ kind: string; n: number }>(sql`SELECT kind, count(*)::int AS n FROM sites GROUP BY kind ORDER BY kind`),
    );
    expect(sites).toEqual([
      { kind: "pole", n: 4 },
      { kind: "building", n: 1 },
      { kind: "point", n: 2 },
    ]);
  });

  it("повторный импорт того же файла ничего не дублирует", async () => {
    const before = await count(t);
    const p = (await parse(t, KML)).body;
    const r = await apply(t, planFrom(p));
    expect(r.body).toMatchObject({ sitesCreated: 0, sitesMatched: 5, endpointSites: 0, routesCreated: 0, routesDuplicate: 5 });
    expect(await count(t)).toEqual(before);
  });

  it("точка в пределах радиуса совпадает с местом, дальше — новое место", async () => {
    const near = await apply(t, { source: "x", points: [{ kind: "pole", position: [49.10002, 55.8] }], lines: [] }); // ~1,3 м
    expect(near.body).toMatchObject({ sitesCreated: 0, sitesMatched: 1 });
    const far = await apply(t, { source: "x", snapM: 0.5, points: [{ kind: "pole", position: [49.10002, 55.8] }], lines: [] });
    expect(far.body).toMatchObject({ sitesCreated: 1, sitesMatched: 0 });
  });

  it("без нарезки по местам линия становится одной трассой", async () => {
    const t2 = await newTenant(db.db);
    const p = (await parse(t2, KML)).body;
    const plan = planFrom(p, { splitAtSites: false });
    plan.lines = plan.lines!.filter((l) => l.name === "Магистраль");
    const r = await apply(t2, plan);
    expect(r.body).toMatchObject({ sitesCreated: 5, endpointSites: 0, routesCreated: 1 });
  });

  it("линия короче радиуса не создаёт ни трасс, ни лишних мест", async () => {
    const t3 = await newTenant(db.db);
    const r = await apply(t3, {
      source: "x",
      points: [],
      lines: [
        {
          kind: "aerial",
          coordinates: [
            [49, 55],
            [49.00001, 55],
          ],
        },
      ],
    });
    expect(r.body).toMatchObject({ sitesCreated: 0, endpointSites: 0, routesCreated: 0, linesSkipped: 1 });
    expect(await count(t3)).toEqual({ sites: 0, routes: 0 });
  });

  it("импорт — одна операция в корзине, отмена убирает всё импортированное", async () => {
    const ops = await api.inject({ method: "GET", url: "/api/v1/operations", headers: { "x-tenant-id": t } });
    const op = (ops.json() as { id: string; kind: string; title: string; summary: { kind: string; text: string }[] }[]).find(
      (o) => o.id === first.operationId,
    )!;
    expect(op).toMatchObject({ kind: "import", title: "Импорт «test.kml»" });
    expect(op.summary.map((s) => s.text)).toEqual(["7 мест", "5 трасс"]);

    // Отменить можно только последним: более поздние импорты ссылаются на эти места — сначала отменяем их.
    const t4 = await newTenant(db.db);
    const r = await apply(t4, planFrom((await parse(t4, KML)).body));
    expect(await count(t4)).toEqual({ sites: 7, routes: 5 });
    const undo = await api.inject({
      method: "POST",
      url: `/api/v1/operations/${r.body.operationId}/undo`,
      headers: { "x-tenant-id": t4 },
    });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(await count(t4)).toEqual({ sites: 0, routes: 0 });
  });

  it("проверяет данные: вид, координаты, лимиты", async () => {
    expect((await apply(t, { source: "x", points: [{ kind: "tower" as never, position: [49, 55] }], lines: [] })).status).toBe(
      400,
    );
    expect((await apply(t, { source: "x", points: [{ kind: "pole", position: [200, 55] }], lines: [] })).status).toBe(400);
    expect((await apply(t, { source: "x", points: [], lines: [{ kind: "aerial", coordinates: [[49, 55]] }] })).status).toBe(400);
  });
});

describe("выгрузка → импорт", () => {
  it("GeoJSON нашей выгрузки переносит места и трассы с видами и статусами в другого оператора", async () => {
    const a = await newTenant(db.db);
    const b = await newTenant(db.db);
    await withTenant(db.db, { tenantId: a }, (tx) => createDemoNetwork(tx, a));
    const exp = await api.inject({ method: "GET", url: "/api/v1/export/network.geojson", headers: { "x-tenant-id": a } });

    const p = (await parse(b, exp.body, "net.geojson")).body;
    expect(p.format).toBe("geojson");
    expect(p.groups.find((g) => g.label === "Узлы связи")).toMatchObject({ geometry: "point", count: 1, suggestedKind: "pop" });
    expect(p.skipped.other).toBe(2); // кабели не импортируются как трассы

    const r = await apply(b, planFrom(p));
    expect(r.body).toMatchObject({ sitesCreated: 5, endpointSites: 0, routesCreated: 4 });
    const kinds = (tenant: string) =>
      withTenant(db.db, { tenantId: tenant }, (tx) =>
        tx.execute(sql`SELECT kind, name, status, round(ST_X(geom)::numeric, 6) AS x FROM sites ORDER BY name`),
      );
    expect(await kinds(b)).toEqual(await kinds(a));
    const lengths = (tenant: string) =>
      withTenant(db.db, { tenantId: tenant }, (tx) =>
        tx.execute(sql`SELECT kind, status, round(length_m::numeric) AS m FROM routes ORDER BY m`),
      );
    expect(await lengths(b)).toEqual(await lengths(a));
  });
});
