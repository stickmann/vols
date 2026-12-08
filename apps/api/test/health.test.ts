import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { appDb } from "./helpers.js";

const db = appDb();
// База, которая не отвечает: порт, где никто не слушает.
const dead = createDb("postgres://vols_app:x@127.0.0.1:1/none", { max: 1 });
const api = buildApp({ db: db.db, devTenantHeader: false });
const apiDead = buildApp({ db: dead.db, devTenantHeader: false });
afterAll(async () => {
  await api.close();
  await apiDead.close();
  await db.close();
  await dead.close();
});

describe("/health", () => {
  it("отвечает версией и состоянием базы", async () => {
    const r = await api.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, db: "ok" });
  });

  it("503, если база не отвечает — для мониторинга и проверки контейнера", async () => {
    const r = await apiDead.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ ok: false, db: "error" });
  });
});
