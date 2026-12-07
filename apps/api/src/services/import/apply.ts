import type { ImportApply, ImportResult, LngLat } from "@vols/shared";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { withOperation } from "../operations.js";

/*
 * Применение импорта одной операцией (её можно отменить из корзины целиком):
 *  1. точки → места; точка рядом с существующим местом (в радиусе snapM) не дублируется;
 *  2. линии → трассы: концы привязываются к местам в радиусе snapM, а где места нет — создаётся;
 *     линия, проходящая через места (опоры), режется на пролёты между ними;
 *  3. пролёт между местами, которые уже соединены трассой, не дублируется — повторный импорт
 *     того же файла ничего не создаёт.
 */

interface SiteRef {
  id: string;
  pos: LngLat;
}

/** Метры в локальной проекции: для поиска «рядом» в пределах десятков метров точности хватает. */
const toXY = ([lng, lat]: LngLat) => [lng * 111320 * Math.cos((lat * Math.PI) / 180), lat * 110540] as const;

/** Поиск ближайшего места в радиусе по сетке ячеек. */
class SiteGrid {
  private cells = new Map<string, SiteRef[]>();
  constructor(private radius: number) {}
  private cell(x: number, y: number) {
    const s = Math.max(this.radius, 1);
    return [Math.floor(x / s), Math.floor(y / s)] as const;
  }
  remove(site: SiteRef) {
    const [cx, cy] = this.cell(...toXY(site.pos));
    const list = this.cells.get(`${cx}:${cy}`);
    if (list) list.splice(list.indexOf(site), 1);
  }
  add(site: SiteRef) {
    const [cx, cy] = this.cell(...toXY(site.pos));
    const k = `${cx}:${cy}`;
    const list = this.cells.get(k);
    if (list) list.push(site);
    else this.cells.set(k, [site]);
  }
  nearest(pos: LngLat): SiteRef | null {
    const [x, y] = toXY(pos);
    const [cx, cy] = this.cell(x, y);
    let best: SiteRef | null = null;
    let bestD = this.radius;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const s of this.cells.get(`${cx + dx}:${cy + dy}`) ?? []) {
          const [sx, sy] = toXY(s.pos);
          const d = Math.hypot(sx - x, sy - y);
          if (d <= bestD) {
            bestD = d;
            best = s;
          }
        }
    return best;
  }
}

const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};

export async function applyImport(tx: Tx, tenantId: string, v: ImportApply): Promise<ImportResult> {
  const existing = await tx.execute<{ id: string; lng: number; lat: number }>(
    sql`SELECT id, ST_X(geom) AS lng, ST_Y(geom) AS lat FROM sites`,
  );
  const grid = new SiteGrid(v.snapM);
  for (const s of existing) grid.add({ id: s.id, pos: [s.lng, s.lat] });

  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const pairs = new Set(
    (await tx.execute<{ a: string; b: string }>(sql`SELECT from_site_id AS a, to_site_id AS b FROM routes`)).map((r) =>
      pairKey(r.a, r.b),
    ),
  );

  const newSites: {
    id: string;
    kind: string;
    name: string | null;
    address: string | null;
    notes: string | null;
    status: string;
    lng: number;
    lat: number;
  }[] = [];
  const newRoutes: {
    id: string;
    kind: string;
    name: string | null;
    notes: string | null;
    status: string;
    from: string;
    to: string;
    geom: unknown;
  }[] = [];
  let sitesMatched = 0;
  let endpointSites = 0;
  let routesDuplicate = 0;
  let linesSkipped = 0;
  const bounds = { w: Infinity, s: Infinity, e: -Infinity, n: -Infinity };
  const extend = ([lng, lat]: LngLat) => {
    bounds.w = Math.min(bounds.w, lng);
    bounds.e = Math.max(bounds.e, lng);
    bounds.s = Math.min(bounds.s, lat);
    bounds.n = Math.max(bounds.n, lat);
  };

  const createSite = (p: {
    kind: string;
    name?: string | null;
    address?: string | null;
    notes?: string | null;
    status?: string;
    position: LngLat;
  }) => {
    const site = { id: randomUUID(), pos: p.position };
    newSites.push({
      id: site.id,
      kind: p.kind,
      name: p.name ?? null,
      address: p.address ?? null,
      notes: p.notes ?? null,
      status: p.status ?? v.status,
      lng: p.position[0],
      lat: p.position[1],
    });
    grid.add(site);
    extend(p.position);
    return site;
  };

  // 1. Точки
  for (const p of v.points) {
    if (grid.nearest(p.position)) sitesMatched++;
    else createSite(p);
  }

  // 2. Линии
  for (const line of v.lines) {
    const coords = line.coordinates;
    // Места на вершинах линии: концы — всегда (создаём, если нет), середина — если режем по местам.
    const at: (SiteRef | null)[] = coords.map((c, i) =>
      i === 0 || i === coords.length - 1 || v.splitAtSites ? grid.nearest(c) : null,
    );
    const created: SiteRef[] = [];
    for (const i of [0, coords.length - 1]) {
      // Последняя точка могла попасть в место, только что созданное на первой.
      if (!at[i] && i > 0) at[i] = grid.nearest(coords[i]!);
      if (!at[i]) {
        at[i] = createSite({ kind: v.endpointKind, position: coords[i]!, status: line.status });
        created.push(at[i]!);
      }
    }
    const dupBefore = routesDuplicate;

    let made = 0;
    let start = 0;
    for (let i = 1; i < coords.length; i++) {
      const site = at[i];
      if (!site) continue;
      const from = at[start]!;
      // Петля в одно место или повтор того же места подряд — не трасса.
      if (site.id !== from.id) {
        const key = pairKey(from.id, site.id);
        if (pairs.has(key)) routesDuplicate++;
        else {
          pairs.add(key);
          // Концы линии — точно в местах (база и так притянет их триггером).
          const seg: LngLat[] = [from.pos, ...coords.slice(start + 1, i), site.pos];
          for (const c of seg) extend(c);
          newRoutes.push({
            id: randomUUID(),
            kind: line.kind,
            name: line.name ?? null,
            notes: line.notes ?? null,
            status: line.status ?? v.status,
            from: from.id,
            to: site.id,
            geom: { type: "LineString", coordinates: seg },
          });
          made++;
        }
      }
      start = i;
    }
    if (made === 0) {
      // От линии ничего не осталось — места на её концах тоже не нужны.
      for (const site of created) {
        grid.remove(site);
        newSites.splice(
          newSites.findIndex((x) => x.id === site.id),
          1,
        );
      }
      if (routesDuplicate === dupBefore) linesSkipped++;
    } else endpointSites += created.length;
  }

  const summary = [
    newSites.length && { kind: "add", text: `${newSites.length} ${plural(newSites.length, "место", "места", "мест")}` },
    newRoutes.length && { kind: "add", text: `${newRoutes.length} ${plural(newRoutes.length, "трасса", "трассы", "трасс")}` },
  ].filter(Boolean);

  const { operationId } = await withOperation(
    tx,
    tenantId,
    { kind: "import", title: `Импорт «${v.source}»`, summary },
    async () => {
      for (let i = 0; i < newSites.length; i += 2000) {
        await tx.execute(sql`
        INSERT INTO sites (id, tenant_id, kind, name, address, notes, status, geom)
        SELECT x.id, ${tenantId}, x.kind::site_kind, x.name, x.address, x.notes, x.status::object_status,
               ST_SetSRID(ST_MakePoint(x.lng, x.lat), 4326)
        FROM jsonb_to_recordset(${JSON.stringify(newSites.slice(i, i + 2000))}::jsonb)
          AS x(id uuid, kind text, name text, address text, notes text, status text, lng float8, lat float8)`);
      }
      for (let i = 0; i < newRoutes.length; i += 1000) {
        await tx.execute(sql`
        INSERT INTO routes (id, tenant_id, kind, name, notes, status, from_site_id, to_site_id, geom)
        SELECT x.id, ${tenantId}, x.kind::route_kind, x.name, x.notes, x.status::object_status, x."from", x."to",
               ST_SetSRID(ST_GeomFromGeoJSON(x.geom::text), 4326)
        FROM jsonb_to_recordset(${JSON.stringify(newRoutes.slice(i, i + 1000))}::jsonb)
          AS x(id uuid, kind text, name text, notes text, status text, "from" uuid, "to" uuid, geom jsonb)`);
      }
    },
  );

  return {
    operationId,
    sitesCreated: newSites.length - endpointSites,
    sitesMatched,
    endpointSites,
    routesCreated: newRoutes.length,
    routesDuplicate,
    linesSkipped,
    bbox: Number.isFinite(bounds.w) ? [bounds.w, bounds.s, bounds.e, bounds.n] : null,
  };
}
