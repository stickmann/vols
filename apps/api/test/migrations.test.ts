import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { appDb, newTenant, ownerDb } from "./helpers.js";

const app = appDb();
const owner = ownerDb();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const OLD_RU = [
  ["Красный", "#e02b2b"],
  ["Зелёный", "#17a81a"],
  ["Синий", "#1f6fd0"],
  ["Жёлтый", "#f2d024"],
  ["Белый", "#f4f4f4"],
  ["Серый", "#9a9a9a"],
  ["Коричневый", "#8b5a2b"],
  ["Фиолетовый", "#8a3ffc"],
  ["Оранжевый", "#ff8c1a"],
  ["Чёрный", "#303030"],
  ["Розовый", "#ff8fb1"],
  ["Бирюзовый", "#30c7c7"],
];

describe("0008: стартовые марки по TIA-598", () => {
  it("перекрашивает только нетронутые стартовые марки, номера волокон не меняются", async () => {
    const t = await newTenant(app.db);
    const ru = sql.raw(`(VALUES ${OLD_RU.map(([n, h], i) => `(${i + 1}, '${n}', '${h}')`).join(", ")}) AS r(i, name, hex)`);
    // Справочник оператора, созданного до перехода: и модули, и волокна по отечественному ряду.
    await owner.db.execute(sql`
      UPDATE cable_type_modules m SET color_name = r.name, color_hex = r.hex FROM ${ru}
      WHERE m.tenant_id = ${t} AND r.i = m.module_no
        AND m.cable_type_id IN (SELECT id FROM cable_types WHERE name LIKE 'ОК%')`);
    await owner.db.execute(sql`
      UPDATE cable_type_fibers f SET color_name = r.name, color_hex = r.hex FROM ${ru}
      WHERE f.tenant_id = ${t} AND r.i = f.position
        AND f.cable_type_id IN (SELECT id FROM cable_types WHERE name LIKE 'ОК%')`);
    // Оператор поправил одну марку под свой паспорт — её не трогаем.
    await owner.db.execute(sql`
      UPDATE cable_type_fibers SET color_name = 'Голубой', color_hex = '#7cc4f0'
      WHERE tenant_id = ${t} AND position = 1 AND cable_type_id = (SELECT id FROM cable_types WHERE tenant_id = ${t} AND name = 'ОКСН 2×8 (16)')`);
    const fibersBefore = await owner.db.execute(
      sql`SELECT id, number, module_no, position FROM cable_type_fibers WHERE tenant_id = ${t} ORDER BY id`,
    );

    const file = readFileSync(new URL("../migrations/0008_tia598_starter_colors.sql", import.meta.url), "utf8");
    for (const stmt of file.split("--> statement-breakpoint")) await owner.db.execute(sql.raw(stmt));

    const colors = async (name: string) => {
      const [r] = await owner.db.execute<{ modules: string[]; fibers: string[] }>(sql`
        SELECT (SELECT array_agg(color_name ORDER BY module_no) FROM cable_type_modules WHERE cable_type_id = ct.id) AS modules,
               (SELECT array_agg(color_name ORDER BY number) FROM cable_type_fibers WHERE cable_type_id = ct.id AND module_no = 1) AS fibers
        FROM cable_types ct WHERE ct.tenant_id = ${t} AND ct.name = ${name}`);
      return r!;
    };
    expect(await colors("ОКСН 4×8 (32)")).toEqual({
      modules: ["Красный", "Зелёный", "Натуральный", "Натуральный"],
      fibers: ["Синий", "Оранжевый", "Зелёный", "Коричневый", "Серый", "Белый", "Красный", "Чёрный"],
    });
    expect((await colors("ОКСН 1×8")).modules).toEqual(["Натуральный"]);
    expect(await colors("ОКСН 2×8 (16)")).toEqual({
      modules: ["Красный", "Зелёный"],
      fibers: ["Голубой", "Зелёный", "Синий", "Жёлтый", "Белый", "Серый", "Коричневый", "Фиолетовый"],
    });
    const [schemes] = await owner.db.execute(
      sql`SELECT count(*)::int AS n FROM color_schemes WHERE tenant_id = ${t} AND name = 'Модули: красный, зелёный, натуральные'`,
    );
    expect(schemes).toEqual({ n: 1 });
    expect(
      await owner.db.execute(
        sql`SELECT id, number, module_no, position FROM cable_type_fibers WHERE tenant_id = ${t} ORDER BY id`,
      ),
    ).toEqual(fibersBefore);
  });
});
