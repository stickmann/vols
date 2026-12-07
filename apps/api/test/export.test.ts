import { inflateRawSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { withTenant } from "../src/db/client.js";
import { createDemoNetwork } from "../src/services/demo-network.js";
import { zip } from "../src/services/export/xlsx.js";
import { appDb, newTenant } from "./helpers.js";

const db = appDb();
const api = buildApp({ db: db.db, devTenantHeader: true });
let tenantId: string;
let emptyTenant: string;

beforeAll(async () => {
  tenantId = await newTenant(db.db);
  emptyTenant = await newTenant(db.db);
  await withTenant(db.db, { tenantId }, (tx) => createDemoNetwork(tx, tenantId));
});
afterAll(async () => {
  await api.close();
  await db.close();
});

const get = (url: string, tenant = tenantId) =>
  api.inject({ method: "GET", url: `/api/v1${url}`, headers: { "x-tenant-id": tenant } });

/** Распаковать ZIP (только deflate/stored, как пишет наш zip()). */
function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString("utf8");
    const start = p + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString("utf8"));
    p = start + size;
  }
  return out;
}

/** Строки листа как массивы текстов/чисел. */
function sheetRows(xml: string): string[][] {
  return [...xml.matchAll(/<row [^>]*>(.*?)<\/row>/g)].map((m) =>
    [...m[1]!.matchAll(/<c [^>]*>(?:<v>(.*?)<\/v>|<is><t[^>]*>(.*?)<\/t><\/is>)<\/c>/g)].map((c) => c[1] ?? c[2] ?? ""),
  );
}

describe("экспорт сети", () => {
  it("GeoJSON: места, трассы и кабели с атрибутами", async () => {
    const r = await get("/export/network.geojson");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("application/geo+json");
    expect(decodeURIComponent(String(r.headers["content-disposition"]))).toMatch(/Сеть .* \d{4}-\d{2}-\d{2}\.geojson$/);
    const fc = r.json() as {
      type: string;
      features: { geometry: { type: string; coordinates: unknown }; properties: Record<string, unknown> }[];
    };
    expect(fc.type).toBe("FeatureCollection");
    const layer = (l: string) => fc.features.filter((f) => f.properties.layer === l);
    expect(layer("site")).toHaveLength(5);
    expect(layer("route")).toHaveLength(4);
    expect(layer("cable")).toHaveLength(2);

    const pop = layer("site").find((f) => f.properties.kind === "pop")!;
    expect(pop.geometry.type).toBe("Point");
    expect((pop.properties.equipment as { kind: string }[]).map((e) => e.kind).sort()).toEqual(["odf", "olt"]);
    const mag = layer("cable").find((f) => String(f.properties.name).startsWith("Магистраль"))!;
    expect(mag.geometry.type).toBe("LineString");
    expect((mag.geometry.coordinates as unknown[]).length).toBeGreaterThanOrEqual(3);
    expect(mag.properties).toMatchObject({ typeName: "ОКСН 4×8 (32)", fiberCount: 32, status: "built" });
    expect(mag.properties.lengthM as number).toBeGreaterThan(100);
  });

  it("KML: папки по видам мест, трассы и кабели, спецсимволы экранированы", async () => {
    await withTenant(db.db, { tenantId }, (tx) => tx.execute(sql`UPDATE sites SET notes = 'A & B <c>' WHERE kind = 'pop'`));
    const r = await get("/export/network.kml");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("kml");
    const kml = r.body;
    expect(kml).toMatch(/^<\?xml/);
    expect(kml).toContain("<Folder><name>Опора</name>");
    expect(kml).toContain("<Folder><name>Трассы</name>");
    expect(kml.match(/<Placemark /g)).toHaveLength(5 + 4 + 2);
    expect(kml).toContain("A &amp; B &lt;c&gt;");
    expect(kml).not.toContain("A & B <c>");
    // Координаты в KML — «долгота,широта».
    expect(kml).toMatch(/<coordinates>49\.\d+,55\.\d+<\/coordinates>/);
  });

  it("Excel: листы мест, трасс, оборудования, кабелей и соединений", async () => {
    const r = await get("/export/network.xlsx");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const files = unzip(r.rawPayload);
    expect([...files.keys()]).toContain("[Content_Types].xml");
    const names = [...files.get("xl/workbook.xml")!.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(["Места", "Трассы", "Оборудование", "Кабели", "Соединения"]);

    const sheet = (i: number) => sheetRows(files.get(`xl/worksheets/sheet${i}.xml`)!);
    expect(sheet(1)[0]).toContain("Широта");
    expect(sheet(1)).toHaveLength(1 + 5);
    expect(sheet(2)).toHaveLength(1 + 4);
    expect(sheet(3)).toHaveLength(1 + 5);
    expect(sheet(3).find((row) => row[0] === "Сплиттер")).toContain("Муфта М-1"); // внутри муфты
    const cables = sheet(4);
    expect(cables).toHaveLength(1 + 2);
    expect(cables.find((row) => row[0]!.startsWith("Магистраль"))).toContain("ОКСН 4×8 (32)");

    // Соединения демо-сети: 2 в узле, 9 в муфте, 8 в ящике; транзита нет в выгрузке.
    const conns = sheet(5);
    expect(conns).toHaveLength(1 + 19);
    expect(conns.filter((row) => row[2] === "Патч-корд")).toHaveLength(1);
    const splitterIn = conns.find((row) => row.some((c) => c.includes("вход 1")))!;
    expect(splitterIn.join(" ")).toMatch(/мод\. 1 · вол\. 1 \(\S+\)/);
  });

  it("пустая сеть выгружается без ошибок", async () => {
    for (const ext of ["geojson", "kml", "xlsx"]) expect((await get(`/export/network.${ext}`, emptyTenant)).statusCode).toBe(200);
    expect((await get("/export/network.geojson", emptyTenant)).json().features).toEqual([]);
  });

  it("ZIP: одинаковые данные — одинаковый файл", () => {
    const files: [string, Buffer][] = [["a.txt", Buffer.from("привет")]];
    expect(zip(files).equals(zip(files))).toBe(true);
    expect(unzip(zip(files)).get("a.txt")).toBe("привет");
  });
});
