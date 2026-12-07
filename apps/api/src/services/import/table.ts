import {
  missingFields,
  normalizeHeader,
  suggestMapping,
  routeKinds,
  siteKinds,
  tableTargets,
  type LngLat,
  type ObjectStatus,
  type RouteKind,
  type SiteKind,
  type TableApply,
  type TableParseResult,
  type TableReport,
  type TableRowReport,
  type TableSheet,
  type TableTarget,
} from "@vols/shared";
import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { HttpError } from "../../errors.js";
import * as net from "../network.js";
import { withOperation } from "../operations.js";
import { guessRouteKind, guessSiteKind } from "./parse.js";
import { connectionRow } from "./table-connections.js";
import { readTable, type RawSheet } from "./table-read.js";

/*
 * Импорт таблиц: листы Excel или CSV → места, трассы, оборудование, кабели, соединения.
 * Ссылки на места и оборудование — по id или по названию (места — ещё по адресу).
 * Строка с id существующего объекта обновляет его. Каждая строка — в своей точке сохранения:
 * ошибка в одной строке не мешает остальным, а в отчёте видно, что с ней не так.
 * Проверка (dryRun) выполняет всё то же самое и откатывает.
 */

// ---------------------------------------------------------------- распознавание листов

const SHEET_NAME_TARGET: [RegExp, TableTarget][] = [
  [/соединен|сварк|развар|splice|connection/i, "connections"],
  [/мест|опор|колод|точк|site/i, "sites"],
  [/трасс|пролет|пролёт|route/i, "routes"],
  [/оборуд|муфт|equipment/i, "equipment"],
  [/кабел|журнал|cable/i, "cables"],
];

export function suggestTarget(name: string, headers: string[]): { target: TableTarget | null; mapping: Record<string, number> } {
  const byName = SHEET_NAME_TARGET.find(([re]) => re.test(name))?.[1];
  let best: { target: TableTarget; score: number; mapping: Record<string, number> } | null = null;
  for (const target of tableTargets) {
    const mapping = suggestMapping(target, headers);
    if (missingFields(target, mapping).length) continue;
    const score = Object.keys(mapping).length + (target === byName ? 3 : 0);
    if (!best || score > best.score) best = { target, score, mapping };
  }
  if (best && best.score >= 2) return { target: best.target, mapping: best.mapping };
  return { target: null, mapping: byName ? suggestMapping(byName, headers) : {} };
}

export function parseTableFile(buf: Buffer, filename: string): TableParseResult {
  const { format, sheets } = readTable(buf, filename);
  const out: TableSheet[] = sheets
    .filter((s: RawSheet) => s.rows.length > 0)
    .map((s) => {
      const headers = s.rows[0]!;
      const { target, mapping } = suggestTarget(s.name, headers);
      return { name: s.name, headers, rows: s.rows.slice(1), target, mapping };
    });
  if (out.length === 0) throw new HttpError(422, "В файле нет данных");
  return { format, sheets: out };
}

// ---------------------------------------------------------------- значения

const SITE_LABELS: Record<string, SiteKind> = {
  "узел связи": "pop",
  ус: "pop",
  узел: "pop",
  опора: "pole",
  оп: "pole",
  столб: "pole",
  колодец: "manhole",
  ккс: "manhole",
  шкаф: "cabinet",
  здание: "building",
  дом: "building",
  "подъезд ввод": "entrance",
  подъезд: "entrance",
  ввод: "entrance",
  точка: "point",
};
const ROUTE_LABELS: Record<string, RouteKind> = {
  подвес: "aerial",
  воздух: "aerial",
  канализация: "duct",
  "в грунте": "ground",
  грунт: "ground",
  "по фасаду": "facade",
  фасад: "facade",
  "внутри здания": "indoor",
};

function siteKind(v: string): SiteKind {
  const n = normalizeHeader(v);
  if (!n) return "point";
  if ((siteKinds as readonly string[]).includes(n)) return n as SiteKind;
  return SITE_LABELS[n] ?? guessSiteKind(n) ?? "point";
}

function routeKind(v: string): RouteKind {
  const n = normalizeHeader(v);
  if (!n) return "aerial";
  if ((routeKinds as readonly string[]).includes(n)) return n as RouteKind;
  return ROUTE_LABELS[n] ?? guessRouteKind(n) ?? "aerial";
}

function status(v: string, fallback: ObjectStatus): ObjectStatus {
  const n = normalizeHeader(v);
  if (!n) return fallback;
  if (/^(planned|проект|проектир|план)/.test(n)) return "planned";
  if (/^(built|построен|смонтир|действ|в работе|эксплуат|рабоч)/.test(n)) return "built";
  if (/^(decommissioned|выведен|демонт|списан|не исп)/.test(n)) return "decommissioned";
  throw new HttpError(422, `Неизвестный статус «${v}» — нужен «Проект», «Построено» или «Выведено»`);
}

const num = (v: string) => {
  const t = v.replace(/\s/g, "").replace(",", ".");
  return t === "" ? NaN : Number(t);
};

function coordinates(lat: string | undefined, lng: string | undefined, combined: string | undefined): LngLat | null {
  let a: number;
  let b: number;
  if (combined) {
    const parts = combined.match(/-?\d+(?:[.,]\d+)?/g) ?? [];
    if (parts.length < 2) throw new HttpError(422, `Не удалось прочитать координаты «${combined}»`);
    [a, b] = [num(parts[0]!), num(parts[1]!)];
  } else {
    if (!lat && !lng) return null;
    [a, b] = [num(lat ?? ""), num(lng ?? "")];
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new HttpError(422, "Координаты не числа");
  // Перепутанные широта и долгота: широта не бывает больше 90.
  if (Math.abs(a) > 90 && Math.abs(b) <= 90) [a, b] = [b, a];
  if (Math.abs(a) > 90 || Math.abs(b) > 180) throw new HttpError(422, `Координаты вне диапазона: ${a}, ${b}`);
  return [Math.round(b * 1e7) / 1e7, Math.round(a * 1e7) / 1e7];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Для сравнения названий: регистр, ё/е, лишние пробелы, «×» и «x» не важны. */
const key = (s: string) => s.toLowerCase().replaceAll("ё", "е").replaceAll("×", "x").replace(/\s+/g, " ").trim();
const text = (v: string | undefined, max: number) => (v ? v.trim().slice(0, max) || null : null);

// ---------------------------------------------------------------- справочники для ссылок

interface SiteInfo extends Record<string, unknown> {
  id: string;
  name: string | null;
  address: string | null;
  pos: LngLat;
}
export interface EqInfo extends Record<string, unknown> {
  id: string;
  parentId: string | null;
  name: string | null;
  siteId: string;
  modelId: string;
  kind: string;
}

export class Refs {
  sites = new Map<string, SiteInfo>();
  siteByName = new Map<string, SiteInfo[]>();
  siteByAddress = new Map<string, SiteInfo[]>();
  equipment = new Map<string, EqInfo>();
  models: { id: string; kind: string; name: string }[] = [];
  types: { id: string; name: string }[] = [];
  routePairs = new Set<string>();
  cableNames = new Set<string>();

  async load(tx: Tx) {
    for (const s of await tx.execute<{ id: string; name: string | null; address: string | null; lng: number; lat: number }>(
      sql`SELECT id, name, address, ST_X(geom) AS lng, ST_Y(geom) AS lat FROM sites`,
    ))
      this.addSite({ id: s.id, name: s.name, address: s.address, pos: [s.lng, s.lat] });
    for (const e of await tx.execute<EqInfo>(
      sql`SELECT id, parent_id AS "parentId", name, site_id AS "siteId", model_id AS "modelId", kind FROM equipment`,
    ))
      this.equipment.set(e.id, e);
    this.models = await tx.execute<{ id: string; kind: string; name: string }>(
      sql`SELECT id, kind::text, name FROM equipment_models`,
    );
    this.types = await tx.execute<{ id: string; name: string }>(sql`SELECT id, name FROM cable_types`);
    for (const r of await tx.execute<{ a: string; b: string }>(sql`SELECT from_site_id AS a, to_site_id AS b FROM routes`))
      this.routePairs.add(pair(r.a, r.b));
    for (const c of await tx.execute<{ name: string; type: string }>(
      sql`SELECT name, cable_type_id AS type FROM cables WHERE name IS NOT NULL`,
    ))
      this.cableNames.add(`${c.type}|${key(c.name)}`);
  }

  addSite(s: SiteInfo) {
    this.sites.set(s.id, s);
    const push = (m: Map<string, SiteInfo[]>, k: string | null) => k && m.set(key(k), [...(m.get(key(k)) ?? []), s]);
    push(this.siteByName, s.name);
    push(this.siteByAddress, s.address);
  }

  site(v: string, what = "Место"): SiteInfo {
    const t = v.trim();
    if (!t) throw new HttpError(422, `${what}: не указано`);
    if (UUID.test(t) && this.sites.has(t.toLowerCase())) return this.sites.get(t.toLowerCase())!;
    for (const [m, by] of [
      [this.siteByName, "названием"],
      [this.siteByAddress, "адресом"],
    ] as const) {
      const found = m.get(key(t)) ?? [];
      if (found.length === 1) return found[0]!;
      if (found.length > 1) throw new HttpError(422, `${what}: несколько мест с ${by} «${t}» — укажите id`);
    }
    throw new HttpError(422, `${what} «${t}» не найдено`);
  }

  /** Оборудование по id или по названию в месте. */
  equipmentAt(v: string, siteId: string, what: string): EqInfo {
    const t = v.trim();
    if (UUID.test(t) && this.equipment.has(t.toLowerCase())) {
      const e = this.equipment.get(t.toLowerCase())!;
      if (e.siteId !== siteId) throw new HttpError(422, `${what} «${t}» стоит в другом месте`);
      return e;
    }
    const found = [...this.equipment.values()].filter((e) => e.siteId === siteId && e.name && key(e.name) === key(t));
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new HttpError(422, `${what}: в месте несколько «${t}» — укажите id`);
    throw new HttpError(422, `${what} «${t}» в этом месте не найдено`);
  }

  model(v: string, kindHint: string | undefined) {
    const k = key(v);
    const loose = (s: string) => key(s).replace(/[\s()«»"-]/g, "");
    const matches = this.models.filter((m) => key(m.name) === k);
    const list = matches.length ? matches : this.models.filter((m) => loose(m.name) === loose(v));
    const hinted = kindHint ? list.filter((m) => m.kind === kindHint) : list;
    if (hinted.length >= 1) return hinted[0]!;
    throw new HttpError(422, `Модели «${v.trim()}» нет в справочнике оборудования`);
  }

  modelName(id: string) {
    return this.models.find((m) => m.id === id)?.name ?? "";
  }

  cableType(v: string) {
    const loose = (s: string) => key(s).replace(/[\s()]/g, "");
    const t = this.types.find((x) => key(x.name) === key(v)) ?? this.types.find((x) => loose(x.name) === loose(v));
    if (!t) throw new HttpError(422, `Марки «${v.trim()}» нет в справочнике типов кабелей`);
    return t;
  }
}

const pair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Метры между точками (для «уже есть место с этим названием рядом»). */
const distM = ([a, b]: LngLat, [c, d]: LngLat) => Math.hypot((a - c) * 111320 * Math.cos((b * Math.PI) / 180), (b - d) * 110540);

const EQ_KINDS: Record<string, string> = {
  муфта: "closure",
  "абонентский ящик": "terminal_box",
  ящик: "terminal_box",
  орк: "terminal_box",
  кросс: "odf",
  сплиттер: "splitter",
  olt: "olt",
  onu: "onu",
};

// ---------------------------------------------------------------- строки

export type Outcome = { status: "create" } | { status: "update" | "skip"; message: string };
export type Row = (field: string) => string | undefined;

async function siteRow(
  tx: Tx,
  tenantId: string,
  refs: Refs,
  get: Row,
  def: ObjectStatus,
  extend: (p: LngLat) => void,
): Promise<Outcome> {
  const id = get("id")?.trim().toLowerCase();
  const pos = coordinates(get("lat"), get("lng"), get("coords"));
  const fields = {
    name: text(get("name"), 120),
    address: text(get("address"), 300),
    notes: text(get("notes"), 2000),
  };
  if (id && refs.sites.has(id)) {
    await net.updateSite(tx, id, {
      ...(get("kind") ? { kind: siteKind(get("kind")!) } : {}),
      ...(get("name") !== undefined && { name: fields.name }),
      ...(get("address") !== undefined && { address: fields.address }),
      ...(get("notes") !== undefined && { notes: fields.notes }),
      ...(get("status") ? { status: status(get("status")!, def) } : {}),
      ...(pos && { position: pos }),
    });
    return { status: "update", message: `Обновлено место «${fields.name ?? refs.sites.get(id)!.name ?? id}»` };
  }
  if (!pos) throw new HttpError(422, "Нет координат");
  // Без id повторный импорт той же таблицы узнаём по названию и положению.
  const same = fields.name ? (refs.siteByName.get(key(fields.name)) ?? []).find((s) => distM(s.pos, pos) < 3) : undefined;
  if (same) return { status: "skip", message: `Место «${fields.name}» уже есть` };
  const newId = await net.createSite(tx, tenantId, {
    kind: siteKind(get("kind") ?? ""),
    position: pos,
    status: status(get("status") ?? "", def),
    ...fields,
  });
  refs.addSite({ id: newId, name: fields.name, address: fields.address, pos });
  extend(pos);
  return { status: "create" };
}

async function routeRow(
  tx: Tx,
  tenantId: string,
  refs: Refs,
  get: Row,
  def: ObjectStatus,
  extend: (p: LngLat) => void,
): Promise<Outcome> {
  const from = refs.site(get("from") ?? "", "Место «от»");
  const to = refs.site(get("to") ?? "", "Место «до»");
  if (from.id === to.id) throw new HttpError(422, "Трасса должна соединять два разных места");
  if (refs.routePairs.has(pair(from.id, to.id)))
    return { status: "skip", message: `Трасса ${from.name ?? "—"} — ${to.name ?? "—"} уже есть` };
  await net.createRoute(tx, tenantId, {
    kind: routeKind(get("kind") ?? ""),
    name: text(get("name"), 120),
    fromSiteId: from.id,
    toSiteId: to.id,
    coordinates: [from.pos, to.pos],
    status: status(get("status") ?? "", def),
    notes: text(get("notes"), 2000),
  });
  refs.routePairs.add(pair(from.id, to.id));
  extend(from.pos);
  extend(to.pos);
  return { status: "create" };
}

async function equipmentRow(tx: Tx, tenantId: string, refs: Refs, get: Row, def: ObjectStatus): Promise<Outcome> {
  const id = get("id")?.trim().toLowerCase();
  const name = text(get("name"), 120);
  const serial = text(get("serial"), 120);
  if (id && refs.equipment.has(id)) {
    await net.updateEquipment(tx, id, {
      ...(get("name") !== undefined && { name }),
      ...(get("notes") !== undefined && { notes: text(get("notes"), 2000) }),
      ...(get("status") ? { status: status(get("status")!, def) } : {}),
    });
    if (get("serial") !== undefined) await tx.execute(sql`UPDATE equipment SET serial = ${serial} WHERE id = ${id}`);
    return { status: "update", message: `Обновлено «${name ?? refs.equipment.get(id)!.name ?? id}»` };
  }
  const site = refs.site(get("site") ?? "");
  const kindHint = get("kind") ? EQ_KINDS[normalizeHeader(get("kind")!)] : undefined;
  const model = refs.model(get("model") ?? "", kindHint);
  const parent = get("parent") ? refs.equipmentAt(get("parent")!, site.id, "Корпус") : null;
  if (
    name &&
    [...refs.equipment.values()].some(
      (e) => e.siteId === site.id && e.modelId === model.id && e.name && key(e.name) === key(name),
    )
  )
    return { status: "skip", message: `«${name}» уже есть в «${site.name ?? site.address ?? "месте"}»` };
  const newId = await net.createEquipment(tx, tenantId, {
    siteId: site.id,
    modelId: model.id,
    parentId: parent?.id ?? null,
    name,
    status: status(get("status") ?? "", def),
    notes: text(get("notes"), 2000),
  });
  if (serial) await tx.execute(sql`UPDATE equipment SET serial = ${serial} WHERE id = ${newId}`);
  refs.equipment.set(newId, {
    id: newId,
    parentId: parent?.id ?? null,
    name,
    siteId: site.id,
    modelId: model.id,
    kind: model.kind,
  });
  return { status: "create" };
}

async function cableRow(tx: Tx, tenantId: string, refs: Refs, get: Row, def: ObjectStatus): Promise<Outcome> {
  const id = get("id")?.trim().toLowerCase();
  const name = text(get("name"), 120);
  if (id) {
    const [c] = await tx.execute<{ id: string }>(sql`SELECT id FROM cables WHERE id = ${UUID.test(id) ? id : null}::uuid`);
    if (c) {
      await net.updateCable(tx, id, {
        ...(get("name") !== undefined && { name }),
        ...(get("notes") !== undefined && { notes: text(get("notes"), 2000) }),
        ...(get("status") ? { status: status(get("status")!, def) } : {}),
      });
      return { status: "update", message: `Обновлён кабель «${name ?? id}»` };
    }
  }
  const type = refs.cableType(get("type") ?? "");
  if (name && refs.cableNames.has(`${type.id}|${key(name)}`)) return { status: "skip", message: `Кабель «${name}» уже есть` };
  const from = refs.site(get("from") ?? "", "Начало");
  const to = refs.site(get("to") ?? "", "Конец");
  if (from.id === to.id) throw new HttpError(422, "Начало и конец кабеля в одном месте");
  const fromEq = get("fromEquipment") ? refs.equipmentAt(get("fromEquipment")!, from.id, "Оборудование в начале") : null;
  const toEq = get("toEquipment") ? refs.equipmentAt(get("toEquipment")!, to.id, "Оборудование в конце") : null;
  const path = await net.shortestPath(tx, from.id, to.id);
  if (!path) throw new HttpError(422, `Между «${from.name ?? from.address}» и «${to.name ?? to.address}» нет пути по трассам`);
  await net.createCable(tx, tenantId, {
    cableTypeId: type.id,
    name,
    status: status(get("status") ?? "", def),
    siteIds: path.siteIds,
    fromEquipmentId: fromEq?.id ?? null,
    toEquipmentId: toEq?.id ?? null,
    slacks: [],
    notes: text(get("notes"), 2000),
  });
  if (name) refs.cableNames.add(`${type.id}|${key(name)}`);
  return { status: "create" };
}

// ---------------------------------------------------------------- применение

class DryRun extends Error {}

const ORDER: Record<TableTarget, number> = { sites: 0, routes: 1, equipment: 2, cables: 3, connections: 4 };

export async function applyTable(tx: Tx, tenantId: string, v: TableApply, dryRun: boolean): Promise<TableReport> {
  const report: TableReport = { sheets: [], rows: [], bbox: null };
  const bounds = { w: Infinity, s: Infinity, e: -Infinity, n: -Infinity };
  const extend = ([lng, lat]: LngLat) => {
    bounds.w = Math.min(bounds.w, lng);
    bounds.e = Math.max(bounds.e, lng);
    bounds.s = Math.min(bounds.s, lat);
    bounds.n = Math.max(bounds.n, lat);
  };
  const addRow = (r: TableRowReport) => {
    if (report.rows.length < 1000) report.rows.push(r);
  };

  const run = async (t: Tx) => {
    const refs = new Refs();
    await refs.load(t);
    // Сначала места, потом трассы между ними, оборудование в них и кабели по трассам.
    const order = v.sheets.map((s, i) => ({ s, i })).sort((a, b) => ORDER[a.s.target] - ORDER[b.s.target]);
    for (const { s, i } of order) {
      const stat = { name: s.name, target: s.target, created: 0, updated: 0, skipped: 0, errors: 0 };
      report.sheets[i] = stat;
      // Вложенное оборудование — после корпусов, даже если в таблице оно выше.
      const rows = s.rows.map((cells, n) => ({ cells, n }));
      if (s.target === "equipment" && "parent" in s.mapping)
        rows.sort((a, b) => Number(!!a.cells[s.mapping.parent!]?.trim()) - Number(!!b.cells[s.mapping.parent!]?.trim()));
      for (const { cells, n } of rows) {
        if (cells.every((c) => !c?.trim())) continue;
        const get: Row = (f) => (f in s.mapping ? (cells[s.mapping[f]!] ?? "") : undefined);
        const fileRow = n + 2; // шапка — строка 1
        try {
          const out = await t.transaction(async (sp) => {
            switch (s.target) {
              case "sites":
                return siteRow(sp, tenantId, refs, get, v.status, extend);
              case "routes":
                return routeRow(sp, tenantId, refs, get, v.status, extend);
              case "equipment":
                return equipmentRow(sp, tenantId, refs, get, v.status);
              case "cables":
                return cableRow(sp, tenantId, refs, get, v.status);
              case "connections":
                return connectionRow(sp, tenantId, refs, get, extend);
            }
          });
          if (out.status === "create") stat.created++;
          else {
            if (out.status === "update") stat.updated++;
            else stat.skipped++;
            addRow({ sheet: i, row: fileRow, status: out.status, message: out.message });
          }
        } catch (e) {
          stat.errors++;
          addRow({ sheet: i, row: fileRow, status: "error", message: errorText(e) });
        }
      }
    }
  };

  if (dryRun) {
    try {
      await tx.transaction(async (sp) => {
        await run(sp);
        throw new DryRun();
      });
    } catch (e) {
      if (!(e instanceof DryRun)) throw e;
    }
  } else {
    const { operationId } = await withOperation(tx, tenantId, { kind: "import", title: `Импорт «${v.source}»` }, () => run(tx));
    // Итог для корзины — по листам.
    const summary = report.sheets
      .filter((s) => s && s.created + s.updated > 0)
      .map((s) => ({ kind: "add", text: `${s.name}: создано ${s.created}${s.updated ? `, обновлено ${s.updated}` : ""}` }));
    await tx.execute(sql`UPDATE operations SET summary = ${JSON.stringify(summary)}::jsonb WHERE id = ${operationId}`);
    report.operationId = operationId;
  }
  report.bbox = Number.isFinite(bounds.w) ? [bounds.w, bounds.s, bounds.e, bounds.n] : null;
  return report;
}

function errorText(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  const pg = e as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = pg.code ?? pg.cause?.code;
  // Сообщения наших триггеров — по-русски и понятны сами по себе.
  const msg = pg.cause?.message ?? pg.message ?? "";
  if (/[а-яё]/i.test(msg) && !msg.startsWith("Failed query")) return msg;
  if (code === "P0001") return msg || "Ошибка данных";
  if (code === "23505") return "Такой объект уже есть";
  if (code === "23503") return "Ссылка на несуществующий объект";
  if (code === "23514") return "Значение не прошло проверку базы";
  return pg.cause?.message ?? pg.message ?? String(e);
}
