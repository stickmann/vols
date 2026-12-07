import type { LngLat } from "@vols/shared";
import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { HttpError } from "../../errors.js";
import { enterCable } from "../splicing.js";
import type { EqInfo, Outcome, Refs, Row } from "./table.js";

/*
 * Строка таблицы соединений: корпус + два конца + потери, кассета, дата.
 *
 * Конец — волокно кабеля, заведённого в корпус, или порт оборудования в корпусе (сплиттер, адаптер кросса).
 * Пишется одной колонкой, как в нашей выгрузке («К-1 · мод. 2 · вол. 15 (синий)», «Сплиттер 1x8 · выход 3»),
 * или раздельно: кабель, модуль, волокно. С модулем номер волокна может быть сквозным (как у нас)
 * или номером в модуле (как в большинстве журналов): «мод. 2 · вол. 3» — третье волокно второго модуля.
 *
 * Кабель, который ещё не заведён в корпус, заводится сам: конец в этом месте привязывается к корпусу,
 * транзитный кабель разрезается (все волокна сначала идут транзитом). Транзитные волокна,
 * которые таблица сваривает иначе, разрезаются. У разрезанного транзитом кабеля в корпусе два конца —
 * какой из них, указывает направление: «К-1 → Узел-2» (любое место по ту сторону).
 */

const CONTAINERS = new Set(["closure", "terminal_box", "odf"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const key = (s: string) => s.toLowerCase().replaceAll("ё", "е").replaceAll("×", "x").replace(/\s+/g, " ").trim();
const text = (v: string | undefined, max: number) => (v ? v.trim().slice(0, max) || null : null);

const KINDS: [RegExp, "fusion" | "mechanical" | "patch"][] = [
  [/^(сварк|fusion|св\b)/i, "fusion"],
  [/^(мех|сплайс|mechanical)/i, "mechanical"],
  [/^(патч|коннект|разъем|разъём|patch)/i, "patch"],
];
const ROLES: Record<string, "in" | "out" | "adapter" | "pon"> = { вход: "in", выход: "out", порт: "adapter", pon: "pon" };

const PORT = /^(вход|выход|порт|pon)\s*(\d+)(?:\s*\((сварка|патч)\))?/i;
const FIBER = /^(?:вол(?:окно)?\.?|ов\.?|№)?\s*(\d+)(?!\s*[.,]\d)/i;
const MODULE = /^мод(?:уль)?\.?\s*(\d+)$/i;
const DIRECTION = [/^(.*?)\s*(?:→|->)\s*(.+)$/, /^(.*?)\s*\((?:к|на|в сторону)\s+«?([^»)]+?)»?\)$/i];

interface End {
  terminalId: string;
  label: string;
}

function kindOf(v: string | undefined) {
  const t = v?.trim();
  if (!t) return null;
  const k = KINDS.find(([re]) => re.test(t))?.[1];
  if (!k) throw new HttpError(422, `Вид соединения «${t}» не распознан: сварка, механический сплайс или патч-корд`);
  return k;
}

const int = (v: string | undefined, what: string) => {
  const t = v?.trim();
  if (!t) return null;
  const n = Number(t.replace(",", "."));
  if (!Number.isInteger(n) || n < 0 || n > 10000) throw new HttpError(422, `${what}: «${t}» — не номер`);
  return n;
};

function loss(v: string | undefined) {
  const t = v?.trim();
  if (!t) return null;
  const n = Number(t.replace(",", ".").replace(/\s*дб$/i, ""));
  if (!Number.isFinite(n) || n < 0 || n >= 100) throw new HttpError(422, `Потери «${t}» — не число в дБ`);
  return n;
}

function date(v: string | undefined) {
  const t = v?.trim();
  if (!t) return null;
  let d: Date | null = null;
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t))) d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  else if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t))) d = new Date(Date.UTC(+m[3]!, +m[2]! - 1, +m[1]!));
  else if (/^\d{5}(\.\d+)?$/.test(t)) d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(t)) * 86400000); // дата Excel
  if (!d || Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1980 || d.getUTCFullYear() > 2100)
    throw new HttpError(422, `Дата «${t}» не распознана`);
  return d;
}

function container(refs: Refs, get: Row): EqInfo {
  const v = get("container")?.trim() ?? "";
  if (!v) throw new HttpError(422, "Корпус: не указан");
  const site = get("site")?.trim() ? refs.site(get("site")!) : null;
  const check = (e: EqInfo) => {
    if (!CONTAINERS.has(e.kind)) throw new HttpError(422, `«${v}» — не муфта, не кросс и не ящик`);
    if (site && e.siteId !== site.id) throw new HttpError(422, `Корпус «${v}» стоит в другом месте`);
    return e;
  };
  if (UUID.test(v) && refs.equipment.has(v.toLowerCase())) return check(refs.equipment.get(v.toLowerCase())!);
  const pool = [...refs.equipment.values()].filter((e) => CONTAINERS.has(e.kind) && (!site || e.siteId === site.id));
  // «Муфта-3 (Муфта)» из нашей выгрузки — вид в скобках.
  for (const t of [v, v.replace(/\s*\([^()]*\)$/, "")]) {
    let found = pool.filter((e) => e.name && key(e.name) === key(t));
    if (!found.length) found = pool.filter((e) => !e.name && key(refs.modelName(e.modelId)) === key(t));
    if (found.length === 1) return found[0]!;
    if (found.length > 1)
      throw new HttpError(
        422,
        site ? `В месте несколько корпусов «${t}» — укажите id` : `Несколько корпусов «${t}» — укажите место`,
      );
  }
  throw new HttpError(422, `Корпус «${v}» ${site ? "в этом месте " : ""}не найден`);
}

function parseCombined(v: string, side: string) {
  const parts = v.split(/\s*·\s*/).filter(Boolean);
  if (parts.length < 2)
    throw new HttpError(422, `${side}: не разобрать «${v}» — нужно «Кабель · мод. 1 · вол. 3» или «Сплиттер · выход 2»`);
  let module: string | null = null;
  for (const p of parts.slice(1, -1)) module = MODULE.exec(p)?.[1] ?? module;
  return { label: parts[0]!, module, point: parts[parts.length - 1]! };
}

interface SpanInfo extends Record<string, unknown> {
  id: string;
  label: string;
  fromSite: string;
  toSite: string;
  fromEq: string | null;
  toEq: string | null;
  sites: string[];
}

async function spansAt(tx: Tx, siteId: string, label: string): Promise<SpanInfo[]> {
  const rows = await tx.execute<SpanInfo>(sql`
    SELECT sp.id, coalesce(cb.name, ct.name) AS label,
           sp.from_site_id AS "fromSite", sp.to_site_id AS "toSite",
           sp.from_equipment_id AS "fromEq", sp.to_equipment_id AS "toEq",
           ARRAY(SELECT sp.from_site_id UNION SELECT sp.to_site_id
                 UNION SELECT r.from_site_id FROM span_routes x JOIN routes r ON r.id = x.route_id WHERE x.span_id = sp.id
                 UNION SELECT r.to_site_id FROM span_routes x JOIN routes r ON r.id = x.route_id WHERE x.span_id = sp.id)::text[] AS sites
    FROM cable_spans sp
    JOIN cables cb ON cb.id = sp.cable_id
    JOIN cable_types ct ON ct.id = cb.cable_type_id
    WHERE sp.from_site_id = ${siteId} OR sp.to_site_id = ${siteId}
       OR EXISTS (SELECT 1 FROM span_routes x JOIN routes r ON r.id = x.route_id
                  WHERE x.span_id = sp.id AND ${siteId} IN (r.from_site_id, r.to_site_id))`);
  return rows.filter((s) => key(s.label) === key(label));
}

async function cableEnd(
  tx: Tx,
  tenantId: string,
  refs: Refs,
  c: EqInfo,
  rawLabel: string,
  module: number | null,
  fiber: number,
): Promise<End> {
  let label = rawLabel.trim();
  let dirSite: string | null = null;
  for (const re of DIRECTION) {
    const m = re.exec(label);
    if (m) {
      label = m[1]!.trim();
      dirSite = refs.site(m[2]!, "Направление").id;
      break;
    }
  }
  const cName = c.name ?? refs.modelName(c.modelId);
  const toward = (s: SpanInfo) => !dirSite || (dirSite !== c.siteId && s.sites.includes(dirSite));

  let spans = await spansAt(tx, c.siteId, label);
  if (!spans.length) throw new HttpError(422, `Кабель «${label}» не проходит через место корпуса «${cName}»`);
  let inside = spans.filter((s) => s.fromEq === c.id || s.toEq === c.id);
  if (!inside.filter(toward).length) {
    // Кабель ещё не заведён в корпус (или заведён только с другой стороны) — заводим.
    const free = spans.filter(
      (s) =>
        toward(s) &&
        ((s.fromSite === c.siteId && !s.fromEq) ||
          (s.toSite === c.siteId && !s.toEq) ||
          (s.fromSite !== c.siteId && s.toSite !== c.siteId)),
    );
    if (!free.length)
      throw new HttpError(
        422,
        inside.length
          ? `У кабеля «${label}» в «${cName}» нет конца с этой стороны`
          : `Кабель «${label}» заведён в другое оборудование этого места`,
      );
    if (free.length > 1) throw new HttpError(422, `В месте несколько кабелей «${label}» — укажите сторону: «${label} → место»`);
    await enterCable(tx, tenantId, c.id, free[0]!.id);
    spans = await spansAt(tx, c.siteId, label);
    inside = spans.filter((s) => s.fromEq === c.id || s.toEq === c.id);
  }
  const cand = inside.filter(toward);
  if (cand.length > 1)
    throw new HttpError(422, `Кабель «${label}» заведён в «${cName}» с двух сторон — укажите сторону: «${label} → место»`);
  const span = cand[0]!;

  const fibers = await tx.execute<{ number: number; moduleNo: number; position: number; terminalId: string }>(sql`
    SELECT f.number, f.module_no AS "moduleNo", f.position, t.id AS "terminalId"
    FROM fibers f JOIN terminals t ON t.fiber_id = f.id AND t.equipment_id = ${c.id}
    WHERE f.span_id = ${span.id}`);
  const f =
    module === null
      ? fibers.find((x) => x.number === fiber)
      : (fibers.find((x) => x.number === fiber && x.moduleNo === module) ??
        fibers.find((x) => x.moduleNo === module && x.position === fiber));
  if (!f) throw new HttpError(422, `В кабеле «${label}» нет волокна ${fiber}${module !== null ? ` в модуле ${module}` : ""}`);
  return { terminalId: f.terminalId, label: `${label} · мод. ${f.moduleNo} · вол. ${f.number}` };
}

async function portEnd(tx: Tx, refs: Refs, c: EqInfo, label: string, m: RegExpExecArray, kind: string | null): Promise<End> {
  // Порт — у оборудования в корпусе или рядом в том же месте (OLT рядом с кроссом).
  const t = key(label);
  const match = (pool: EqInfo[]) => {
    const named = pool.filter((e) => e.name && key(e.name) === t);
    return named.length ? named : pool.filter((e) => key(refs.modelName(e.modelId)) === t);
  };
  const all = [...refs.equipment.values()];
  let found = match(all.filter((e) => e.id === c.id || e.parentId === c.id));
  if (!found.length) found = match(all.filter((e) => e.siteId === c.siteId));
  if (found.length > 1) throw new HttpError(422, `В месте несколько «${label}» — назовите их по-разному`);
  const e = found[0];
  if (!e) throw new HttpError(422, `В месте нет оборудования «${label}» и не заведён кабель с таким названием`);
  const role = ROLES[m[1]!.toLowerCase()]!;
  const face =
    role !== "adapter" ? null : m[3] ? (m[3].toLowerCase() === "патч" ? "front" : "rear") : kind === "patch" ? "front" : "rear";
  const no = Number(m[2]);
  const [p] = await tx.execute<{ id: string }>(sql`
    SELECT id FROM terminals
    WHERE equipment_id = ${e.id} AND kind = 'port' AND port_role = ${role}::port_role AND port_no = ${no}
      AND port_face IS NOT DISTINCT FROM ${face}::port_face`);
  if (!p) throw new HttpError(422, `У «${label}» нет порта «${m[0]}»`);
  return { terminalId: p.id, label: `${label} · ${m[0]}` };
}

async function resolveEnd(
  tx: Tx,
  tenantId: string,
  refs: Refs,
  c: EqInfo,
  get: Row,
  side: "a" | "b",
  kind: string | null,
): Promise<End> {
  const what = side === "a" ? "Откуда" : "Куда";
  const combined = get(side)?.trim();
  let label: string, module: string | null, point: string;
  if (combined) ({ label, module, point } = parseCombined(combined, what));
  else {
    label = get(`${side}Cable`)?.trim() ?? "";
    module = get(`${side}Module`)?.trim() || null;
    point = get(`${side}Fiber`)?.trim() ?? "";
    if (!label || !point) throw new HttpError(422, `${what}: не указаны кабель и волокно`);
  }
  const port = PORT.exec(point);
  if (port) return portEnd(tx, refs, c, label, port, kind);
  const fiber = FIBER.exec(point);
  if (!fiber) throw new HttpError(422, `${what}: «${point}» — не номер волокна и не порт`);
  const mod = module === null ? null : Number(module);
  if (mod !== null && !Number.isInteger(mod)) throw new HttpError(422, `${what}: модуль «${module}» — не номер`);
  return cableEnd(tx, tenantId, refs, c, label, mod, Number(fiber[1]));
}

export async function connectionRow(
  tx: Tx,
  tenantId: string,
  refs: Refs,
  get: Row,
  extend: (p: LngLat) => void,
): Promise<Outcome> {
  const c = container(refs, get);
  const explicit = kindOf(get("kind"));
  const a = await resolveEnd(tx, tenantId, refs, c, get, "a", explicit);
  const b = await resolveEnd(tx, tenantId, refs, c, get, "b", explicit);
  if (a.terminalId === b.terminalId) throw new HttpError(422, "Оба конца соединения — одна и та же точка");

  const existing = await tx.execute<{ id: string; kind: string; a: string; b: string }>(sql`
    SELECT id, kind::text, a_terminal_id AS a, b_terminal_id AS b FROM connections
    WHERE a_terminal_id IN (${a.terminalId}, ${b.terminalId}) OR b_terminal_id IN (${a.terminalId}, ${b.terminalId})`);
  const through: string[] = [];
  for (const x of existing) {
    if (x.kind === "through") through.push(x.id);
    else if (new Set([x.a, x.b, a.terminalId, b.terminalId]).size === 2)
      return { status: "skip", message: `Соединение ${a.label} — ${b.label} уже есть` };
    else {
      const busy = [x.a, x.b].includes(a.terminalId) ? a.label : b.label;
      throw new HttpError(422, `«${busy}» уже соединено с другой точкой`);
    }
  }
  // Транзитное волокно, которое таблица сваривает по-другому, разрезаем.
  if (through.length)
    await tx.execute(
      sql`DELETE FROM connections WHERE id IN (${sql.join(
        through.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );

  let kind = explicit;
  if (!kind) {
    const [r] = await tx.execute<{ patch: boolean }>(sql`
      SELECT bool_or(port_face = 'front' OR port_role = 'pon') AS patch FROM terminals WHERE id IN (${a.terminalId}, ${b.terminalId})`);
    kind = r?.patch ? "patch" : "fusion";
  }
  await tx.execute(sql`
    INSERT INTO connections (tenant_id, kind, site_id, equipment_id, a_terminal_id, b_terminal_id,
                             loss_db, tray_no, slot_no, performed_at, performed_by, notes)
    VALUES (${tenantId}, ${kind}::connection_kind, ${c.siteId}, ${c.id}, ${a.terminalId}, ${b.terminalId},
            ${loss(get("loss"))}, ${int(get("tray"), "Кассета")}, ${int(get("slot"), "Место в кассете")},
            ${date(get("date"))?.toISOString() ?? null}::timestamptz, ${text(get("performer"), 120)}, ${text(get("notes"), 2000)})`);
  const pos = refs.sites.get(c.siteId)?.pos;
  if (pos) extend(pos);
  return { status: "create" };
}
