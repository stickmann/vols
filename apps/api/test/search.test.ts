import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { appDb, newTenant } from "./helpers.js";

const db = appDb();
const api = buildApp({ db: db.db, devTenantHeader: true });
let tenantId: string;
let otherTenantId: string;

beforeAll(async () => {
  tenantId = await newTenant(db.db);
  otherTenantId = await newTenant(db.db);
});
afterAll(async () => {
  await api.close();
  await db.close();
});

const call = async (method: "GET" | "POST", url: string, payload?: unknown, tenant = tenantId) => {
  const res = await api.inject({ method, url: `/api/v1${url}`, headers: { "x-tenant-id": tenant }, payload: payload as never });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
};
const find = async (q: string, tenant = tenantId) => {
  const r = await call("GET", `/search?q=${encodeURIComponent(q)}`, undefined, tenant);
  expect(r.status).toBe(200);
  return r.body as {
    type: string;
    id: string;
    name: string | null;
    detail: string | null;
    siteName: string | null;
    siteId: string | null;
    at: number[] | null;
    bbox: number[] | null;
  }[];
};

describe("Поиск по объектам", () => {
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const site = async (key: string, v: object) => (ids[key] = (await call("POST", "/sites", v)).body.id);
    await site("pop", { kind: "pop", name: "Узел Центральный", position: [49.1, 55.8], address: "ул. Ленина, 1" });
    await site("p15", { kind: "pole", name: "Опора №15", position: [49.101, 55.8] });
    await site("p150", { kind: "pole", name: "Опора №150", position: [49.102, 55.8] });
    await site("house", { kind: "building", position: [49.103, 55.8], address: "ул. Пушкина, 5" });
    await site("yolka", { kind: "pole", name: "Ёлочная", position: [49.104, 55.8] });

    for (const [from, to] of [
      ["pop", "p15"],
      ["p15", "p150"],
    ] as const) {
      const r = await call("POST", "/routes", {
        kind: "aerial",
        fromSiteId: ids[from],
        toSiteId: ids[to],
        coordinates: [
          [0, 0],
          [0, 0],
        ],
      });
      expect(r.status).toBe(201);
    }

    const models = (await call("GET", "/equipment-models")).body as { id: string; kind: string; name: string }[];
    const closure = models.find((m) => m.kind === "closure")!;
    ids.closureModel = closure.name;
    const eq = await call("POST", "/equipment", { siteId: ids.p15, modelId: closure.id, name: "М-12" });
    expect(eq.status).toBe(201);
    ids.m12 = eq.body.id;

    const types = (await call("GET", "/cable-types")).body as { id: string; name: string }[];
    const cab = await call("POST", "/cables", {
      cableTypeId: types.find((t) => t.name === "ОКСН 1×8")!.id,
      name: "К-Магистраль",
      siteIds: [ids.pop, ids.p15, ids.p150],
    });
    expect(cab.status).toBe(201);
    ids.cable = cab.body.id;
  });

  it("находит место по названию и отдаёт точку на карте", async () => {
    const r = await find("центральный");
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ type: "site", id: ids.pop, siteId: ids.pop, detail: "ул. Ленина, 1" });
    expect(r[0]!.at![0]).toBeCloseTo(49.1, 6);
  });

  it("находит место без названия по адресу", async () => {
    const r = await find("пушкина");
    expect(r.map((h) => h.id)).toEqual([ids.house]);
  });

  it("целое число выше, чем начало другого числа", async () => {
    const r = await find("15");
    expect(r.slice(0, 2).map((h) => h.id)).toEqual([ids.p15, ids.p150]);
  });

  it("не различает ё и е", async () => {
    expect((await find("елочная")).map((h) => h.id)).toEqual([ids.yolka]);
    expect((await find("ЁЛОЧ")).map((h) => h.id)).toEqual([ids.yolka]);
  });

  it("находит оборудование с местом, где оно стоит", async () => {
    const r = await find("м-12");
    expect(r[0]).toMatchObject({
      type: "equipment",
      id: ids.m12,
      siteId: ids.p15,
      siteName: "Опора №15",
      detail: ids.closureModel,
    });
    expect(r[0]!.at).not.toBeNull();
  });

  it("слова запроса ищутся в разных полях", async () => {
    const r = await find("М-12 опора");
    expect(r.map((h) => h.id)).toEqual([ids.m12]);
    expect(await find("М-12 Пушкина")).toEqual([]);
  });

  it("находит кабель по названию и типу, с границами для показа", async () => {
    const r = await find("магистраль");
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ type: "cable", id: ids.cable, detail: "ОКСН 1×8", siteId: null, at: null });
    const [w, s, e, n] = r[0]!.bbox!;
    expect(w).toBeCloseTo(49.1, 6);
    expect(e).toBeCloseTo(49.102, 6);
    expect(s).toBeLessThanOrEqual(n!);
    expect((await find("оксн 1×8")).map((h) => h.id)).toContain(ids.cable);
  });

  it("спецсимволы не ломают запрос", async () => {
    expect(await find("%")).toEqual([]);
    expect(await find("_")).toEqual([]);
    expect(await find("'; drop table sites; --")).toEqual([]);
  });

  it("не показывает объекты другого оператора", async () => {
    expect(await find("центральный", otherTenantId)).toEqual([]);
    expect(await find("М-12", otherTenantId)).toEqual([]);
  });

  it("проверяет запрос и ограничивает число результатов", async () => {
    expect((await call("GET", "/search?q=")).status).toBe(400);
    expect((await call("GET", "/search?q=x&limit=500")).status).toBe(400);
    const r = await call("GET", "/search?q=опора&limit=1");
    expect(r.body).toHaveLength(1);
  });
});
