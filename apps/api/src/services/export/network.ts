import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { cableJournalRows } from "../documents/journal.js";
import { xlsx, type Sheet } from "./xlsx.js";

/*
 * Экспорт сети оператора: GeoJSON и KML (Google Earth, QGIS, карты подрядчиков) и книга Excel.
 * Данные не запираются в сервисе: всё, что видно на карте и в разварках, можно забрать.
 */

const SITE_KIND: Record<string, string> = {
  pop: "Узел связи",
  pole: "Опора",
  manhole: "Колодец",
  cabinet: "Шкаф",
  building: "Здание",
  entrance: "Подъезд / ввод",
  point: "Точка",
};
const ROUTE_KIND: Record<string, string> = {
  aerial: "Подвес",
  duct: "Канализация",
  ground: "В грунте",
  facade: "По фасаду",
  indoor: "Внутри здания",
};
const EQ_KIND: Record<string, string> = {
  closure: "Муфта",
  terminal_box: "Абонентский ящик",
  odf: "Кросс",
  splitter: "Сплиттер",
  olt: "OLT",
  onu: "ONU",
};
const STATUS: Record<string, string> = { planned: "Проект", built: "Построено", decommissioned: "Выведено" };
const CONN_KIND: Record<string, string> = { fusion: "Сварка", mechanical: "Механический сплайс", patch: "Патч-корд" };

type LngLat = [number, number];

interface SiteRow extends Record<string, unknown> {
  id: string;
  kind: string;
  name: string | null;
  address: string | null;
  status: string;
  notes: string | null;
  lng: number;
  lat: number;
  equipment: {
    id: string;
    kind: string;
    name: string | null;
    model: string;
    serial: string | null;
    status: string;
    parentId: string | null;
  }[];
}
interface RouteRow extends Record<string, unknown> {
  id: string;
  kind: string;
  name: string | null;
  status: string;
  notes: string | null;
  lengthM: number;
  fromSiteId: string;
  toSiteId: string;
  fromSite: string | null;
  toSite: string | null;
  coordinates: LngLat[];
}
interface SpanRow extends Record<string, unknown> {
  id: string;
  cableId: string;
  seq: number;
  name: string | null;
  typeName: string;
  fiberCount: number;
  status: string;
  lengthM: number;
  fromSite: string | null;
  toSite: string | null;
  coordinates: LngLat[] | null;
}

export async function loadExport(tx: Tx) {
  const sites = await tx.execute<SiteRow>(sql`
    SELECT s.id, s.kind, s.name, s.address, s.status, s.notes, ST_X(s.geom) AS lng, ST_Y(s.geom) AS lat,
           coalesce((SELECT jsonb_agg(jsonb_build_object(
                       'id', e.id, 'kind', e.kind, 'name', e.name, 'model', m.name, 'serial', e.serial,
                       'status', e.status, 'parentId', e.parent_id) ORDER BY e.parent_id NULLS FIRST, e.name, e.id)
                     FROM equipment e JOIN equipment_models m ON m.id = e.model_id WHERE e.site_id = s.id), '[]'::jsonb) AS equipment
    FROM sites s ORDER BY s.name NULLS LAST, s.id`);
  const routes = await tx.execute<RouteRow>(sql`
    SELECT r.id, r.kind, r.name, r.status, r.notes, round(r.length_m::numeric, 1)::float AS "lengthM",
           r.from_site_id AS "fromSiteId", r.to_site_id AS "toSiteId",
           coalesce(fs.name, fs.address) AS "fromSite", coalesce(ts.name, ts.address) AS "toSite",
           (ST_AsGeoJSON(r.geom, 7)::jsonb) -> 'coordinates' AS coordinates
    FROM routes r JOIN sites fs ON fs.id = r.from_site_id JOIN sites ts ON ts.id = r.to_site_id
    ORDER BY r.name NULLS LAST, r.id`);
  const spans = await tx.execute<SpanRow>(sql`
    SELECT sp.id, c.id AS "cableId", sp.seq, c.name, t.name AS "typeName", c.status,
           (SELECT count(*)::int FROM cable_type_fibers f WHERE f.cable_type_id = t.id) AS "fiberCount",
           round((coalesce(p.len, 0) + coalesce((SELECT sum(length_m) FROM cable_slacks k WHERE k.span_id = sp.id), 0))::numeric, 1)::float AS "lengthM",
           coalesce(fs.name, fs.address) AS "fromSite", coalesce(ts.name, ts.address) AS "toSite",
           (ST_AsGeoJSON(p.geom, 7)::jsonb) -> 'coordinates' AS coordinates
    FROM cable_spans sp
    JOIN cables c ON c.id = sp.cable_id
    JOIN cable_types t ON t.id = c.cable_type_id
    JOIN sites fs ON fs.id = sp.from_site_id
    JOIN sites ts ON ts.id = sp.to_site_id
    CROSS JOIN LATERAL (
      SELECT ST_LineMerge(ST_MakeLine(array_agg(CASE WHEN x.reversed THEN ST_Reverse(rt.geom) ELSE rt.geom END ORDER BY x.seq))) AS geom,
             sum(rt.length_m) AS len
      FROM span_routes x JOIN routes rt ON rt.id = x.route_id WHERE x.span_id = sp.id
    ) p
    ORDER BY c.name NULLS LAST, c.id, sp.seq`);
  return { sites, routes, spans };
}

// ---------------------------------------------------------------- GeoJSON

export async function networkGeoJson(tx: Tx) {
  const { sites, routes, spans } = await loadExport(tx);
  const features: unknown[] = [];
  for (const s of sites) {
    features.push({
      type: "Feature",
      id: s.id,
      geometry: { type: "Point", coordinates: [s.lng, s.lat] },
      properties: {
        layer: "site",
        id: s.id,
        kind: s.kind,
        kindName: SITE_KIND[s.kind] ?? s.kind,
        name: s.name,
        address: s.address,
        status: s.status,
        notes: s.notes,
        equipment: s.equipment,
      },
    });
  }
  for (const r of routes) {
    features.push({
      type: "Feature",
      id: r.id,
      geometry: { type: "LineString", coordinates: r.coordinates },
      properties: {
        layer: "route",
        id: r.id,
        kind: r.kind,
        kindName: ROUTE_KIND[r.kind] ?? r.kind,
        name: r.name,
        status: r.status,
        lengthM: r.lengthM,
        fromSiteId: r.fromSiteId,
        toSiteId: r.toSiteId,
        notes: r.notes,
      },
    });
  }
  for (const p of spans) {
    if (!p.coordinates) continue; // пролёт без трасс на карте не показать
    features.push({
      type: "Feature",
      id: p.id,
      geometry: lineGeometry(p.coordinates),
      properties: {
        layer: "cable",
        id: p.id,
        cableId: p.cableId,
        spanSeq: p.seq,
        name: p.name,
        typeName: p.typeName,
        fiberCount: p.fiberCount,
        status: p.status,
        lengthM: p.lengthM,
        fromSite: p.fromSite,
        toSite: p.toSite,
      },
    });
  }
  return { type: "FeatureCollection", features };
}

/** ST_LineMerge даёт MultiLineString, если трассы пролёта не сходятся в одну линию. */
const lineGeometry = (coords: unknown) =>
  Array.isArray(coords) && Array.isArray(coords[0]) && Array.isArray((coords[0] as unknown[])[0])
    ? { type: "MultiLineString", coordinates: coords }
    : { type: "LineString", coordinates: coords };

// ---------------------------------------------------------------- KML

const x = (s: string | number | null | undefined) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

const coordsKml = (c: LngLat[]) => c.map(([lng, lat]) => `${lng},${lat}`).join(" ");
const data = (fields: [string, string | number | null | undefined][]) =>
  `<ExtendedData>${fields
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `<Data name="${x(k)}"><value>${x(v)}</value></Data>`)
    .join("")}</ExtendedData>`;

/** Цвет KML — aabbggrr. */
const kmlColor = (hex: string, alpha = "ff") => `${alpha}${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`;

export async function networkKml(tx: Tx, operator: string) {
  const { sites, routes, spans } = await loadExport(tx);
  const styles = [
    `<Style id="site"><IconStyle><scale>0.7</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LabelStyle><scale>0.7</scale></LabelStyle></Style>`,
    `<Style id="route"><LineStyle><color>${kmlColor("#0f766e")}</color><width>3</width></LineStyle></Style>`,
    `<Style id="cable"><LineStyle><color>${kmlColor("#ea580c")}</color><width>2</width></LineStyle></Style>`,
  ].join("");

  // Места — по видам, чтобы в Google Earth включать опоры и колодцы отдельно.
  const byKind = new Map<string, SiteRow[]>();
  for (const s of sites) byKind.set(s.kind, [...(byKind.get(s.kind) ?? []), s]);
  const siteFolders = [...byKind.entries()]
    .map(
      ([kind, list]) =>
        `<Folder><name>${x(SITE_KIND[kind] ?? kind)}</name>${list
          .map((s) => {
            const eq = s.equipment
              .map((e) => `${EQ_KIND[e.kind] ?? e.kind} ${e.name ?? ""} (${e.model})`.replace(/\s+/g, " "))
              .join("; ");
            return (
              `<Placemark id="site-${s.id}"><name>${x(s.name ?? s.address ?? SITE_KIND[s.kind])}</name><styleUrl>#site</styleUrl>` +
              data([
                ["Вид", SITE_KIND[s.kind] ?? s.kind],
                ["Адрес", s.address],
                ["Статус", STATUS[s.status] ?? s.status],
                ["Оборудование", eq],
                ["Примечание", s.notes],
                ["id", s.id],
              ]) +
              `<Point><coordinates>${s.lng},${s.lat}</coordinates></Point></Placemark>`
            );
          })
          .join("")}</Folder>`,
    )
    .join("");

  const routePlacemarks = routes
    .map(
      (r) =>
        `<Placemark id="route-${r.id}"><name>${x(r.name ?? `${ROUTE_KIND[r.kind] ?? r.kind} ${r.fromSite ?? ""} — ${r.toSite ?? ""}`)}</name><styleUrl>#route</styleUrl>` +
        data([
          ["Вид", ROUTE_KIND[r.kind] ?? r.kind],
          ["Статус", STATUS[r.status] ?? r.status],
          ["Длина, м", r.lengthM],
          ["От", r.fromSite],
          ["До", r.toSite],
          ["Примечание", r.notes],
          ["id", r.id],
        ]) +
        `<LineString><tessellate>1</tessellate><coordinates>${coordsKml(r.coordinates)}</coordinates></LineString></Placemark>`,
    )
    .join("");

  const cablePlacemarks = spans
    .filter((p) => p.coordinates)
    .map((p) => {
      const g = lineGeometry(p.coordinates);
      const lines =
        g.type === "LineString"
          ? `<LineString><tessellate>1</tessellate><coordinates>${coordsKml(p.coordinates!)}</coordinates></LineString>`
          : `<MultiGeometry>${(p.coordinates as unknown as LngLat[][])
              .map((c) => `<LineString><tessellate>1</tessellate><coordinates>${coordsKml(c)}</coordinates></LineString>`)
              .join("")}</MultiGeometry>`;
      return (
        `<Placemark id="span-${p.id}"><name>${x(p.name ?? p.typeName)}</name><styleUrl>#cable</styleUrl>` +
        data([
          ["Марка", p.typeName],
          ["Волокон", p.fiberCount],
          ["Статус", STATUS[p.status] ?? p.status],
          ["Длина с запасами, м", p.lengthM],
          ["От", p.fromSite],
          ["До", p.toSite],
          ["Пролёт", p.seq],
          ["id кабеля", p.cableId],
        ]) +
        lines +
        `</Placemark>`
      );
    })
    .join("");

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>` +
    `<name>${x(`Сеть ${operator}`)}</name>${styles}` +
    `<Folder><name>Места</name>${siteFolders}</Folder>` +
    `<Folder><name>Трассы</name>${routePlacemarks}</Folder>` +
    `<Folder><name>Кабели</name>${cablePlacemarks}</Folder>` +
    `</Document></kml>\n`
  );
}

// ---------------------------------------------------------------- Excel

interface ConnRow extends Record<string, unknown> {
  site: string | null;
  container: string | null;
  containerKind: string | null;
  kind: string;
  aText: string;
  bText: string;
  lossDb: number | null;
  trayNo: number | null;
  slotNo: number | null;
  performedAt: string | null;
  performedBy: string | null;
  notes: string | null;
}

/** Соединения (без транзита неразрезанных волокон) с подписями обоих концов. */
async function connectionRows(tx: Tx): Promise<ConnRow[]> {
  const end = (t: string) =>
    sql.raw(`
    CASE WHEN ${t}.kind = 'fiber_end' THEN
      coalesce(${t}_c.name, ${t}_ct.name)
        -- Два конца с одной подписью в корпусе (кабель разрезан транзитом) — указываем сторону.
        || CASE WHEN ${t}.equipment_id IS NOT NULL AND (
             SELECT count(*) FROM cable_spans x JOIN cables xc ON xc.id = x.cable_id
             JOIN cable_types xt ON xt.id = xc.cable_type_id
             WHERE ${t}.equipment_id IN (x.from_equipment_id, x.to_equipment_id)
               AND coalesce(xc.name, xt.name) = coalesce(${t}_c.name, ${t}_ct.name)) > 1
           THEN ' → ' || coalesce(${t}_far.name, ${t}_far.address) ELSE '' END
        || ' · мод. ' || ${t}_f.module_no || ' · вол. ' || ${t}_f.number
        || coalesce(' (' || ${t}_cf.color_name || ')', '')
    ELSE
      coalesce(${t}_e.name, ${t}_m.name) || ' · '
        || CASE ${t}.port_role WHEN 'in' THEN 'вход' WHEN 'out' THEN 'выход' WHEN 'adapter' THEN 'порт' ELSE 'PON' END
        || ' ' || ${t}.port_no
        || CASE ${t}.port_face WHEN 'rear' THEN ' (сварка)' WHEN 'front' THEN ' (патч)' ELSE '' END
    END`);
  const joins = (t: string) =>
    sql.raw(`
    LEFT JOIN fibers ${t}_f ON ${t}_f.id = ${t}.fiber_id
    LEFT JOIN cable_spans ${t}_sp ON ${t}_sp.id = ${t}_f.span_id
    LEFT JOIN cables ${t}_c ON ${t}_c.id = ${t}_sp.cable_id
    LEFT JOIN sites ${t}_far ON ${t}_far.id = CASE ${t}.fiber_side WHEN 'a' THEN ${t}_sp.to_site_id ELSE ${t}_sp.from_site_id END
    LEFT JOIN cable_types ${t}_ct ON ${t}_ct.id = ${t}_c.cable_type_id
    LEFT JOIN cable_type_fibers ${t}_cf ON ${t}_cf.cable_type_id = ${t}_ct.id AND ${t}_cf.number = ${t}_f.number
    LEFT JOIN equipment ${t}_e ON ${t}_e.id = ${t}.equipment_id
    LEFT JOIN equipment_models ${t}_m ON ${t}_m.id = ${t}_e.model_id`);
  return tx.execute<ConnRow>(sql`
    SELECT coalesce(s.name, s.address) AS site, coalesce(e.name, m.name) AS container, e.kind AS "containerKind",
           cn.kind, ${end("ta")} AS "aText", ${end("tb")} AS "bText",
           cn.loss_db::float AS "lossDb", cn.tray_no AS "trayNo", cn.slot_no AS "slotNo",
           to_char(cn.performed_at, 'YYYY-MM-DD') AS "performedAt", cn.performed_by AS "performedBy", cn.notes
    FROM connections cn
    JOIN sites s ON s.id = cn.site_id
    LEFT JOIN equipment e ON e.id = cn.equipment_id
    LEFT JOIN equipment_models m ON m.id = e.model_id
    JOIN terminals ta ON ta.id = cn.a_terminal_id ${joins("ta")}
    JOIN terminals tb ON tb.id = cn.b_terminal_id ${joins("tb")}
    WHERE cn.kind <> 'through'
    ORDER BY s.name NULLS LAST, container NULLS LAST, cn.tray_no NULLS LAST, cn.slot_no NULLS LAST, "aText"`);
}

export async function networkXlsx(tx: Tx): Promise<Buffer> {
  const { sites, routes } = await loadExport(tx);
  const journal = await cableJournalRows(tx);
  const conns = await connectionRows(tx);

  const eqNames = new Map<string, string>();
  for (const s of sites) for (const e of s.equipment) eqNames.set(e.id, e.name ?? `${EQ_KIND[e.kind] ?? e.kind} ${e.model}`);

  const sheets: Sheet[] = [
    {
      name: "Места",
      columns: [
        { header: "Вид", width: 16 },
        { header: "Название", width: 24 },
        { header: "Адрес", width: 32 },
        { header: "Статус", width: 12 },
        { header: "Широта", width: 12 },
        { header: "Долгота", width: 12 },
        { header: "Оборудование", width: 10 },
        { header: "Примечание", width: 30 },
        { header: "id", width: 38 },
      ],
      rows: sites.map((s) => [
        SITE_KIND[s.kind] ?? s.kind,
        s.name,
        s.address,
        STATUS[s.status] ?? s.status,
        round(s.lat, 7),
        round(s.lng, 7),
        s.equipment.length,
        s.notes,
        s.id,
      ]),
    },
    {
      name: "Трассы",
      columns: [
        { header: "Вид", width: 16 },
        { header: "Название", width: 24 },
        { header: "От", width: 24 },
        { header: "До", width: 24 },
        { header: "Длина, м", width: 10 },
        { header: "Статус", width: 12 },
        { header: "Примечание", width: 30 },
        { header: "id", width: 38 },
      ],
      rows: routes.map((r) => [
        ROUTE_KIND[r.kind] ?? r.kind,
        r.name,
        r.fromSite,
        r.toSite,
        r.lengthM,
        STATUS[r.status] ?? r.status,
        r.notes,
        r.id,
      ]),
    },
    {
      name: "Оборудование",
      columns: [
        { header: "Вид", width: 18 },
        { header: "Название", width: 22 },
        { header: "Модель", width: 30 },
        { header: "Место", width: 24 },
        { header: "Внутри", width: 22 },
        { header: "Серийный номер", width: 18 },
        { header: "Статус", width: 12 },
        { header: "id", width: 38 },
      ],
      rows: sites.flatMap((s) =>
        s.equipment.map((e) => [
          EQ_KIND[e.kind] ?? e.kind,
          e.name,
          e.model,
          s.name ?? s.address,
          e.parentId ? eqNames.get(e.parentId) : null,
          e.serial,
          STATUS[e.status] ?? e.status,
          e.id,
        ]),
      ),
    },
    {
      name: "Кабели",
      columns: [
        { header: "Кабель", width: 26 },
        { header: "Марка", width: 22 },
        { header: "Статус", width: 12 },
        { header: "Волокон", width: 9 },
        { header: "Занято", width: 9 },
        { header: "Начало: место", width: 22 },
        { header: "Начало: оборудование", width: 22 },
        { header: "Конец: место", width: 22 },
        { header: "Конец: оборудование", width: 22 },
        { header: "Пролётов", width: 9 },
        { header: "По трассе, м", width: 12 },
        { header: "Запасы, м", width: 10 },
        { header: "Всего, м", width: 10 },
        { header: "id", width: 38 },
      ],
      rows: journal.map((c) => [
        c.name,
        c.typeName,
        STATUS[c.status] ?? c.status,
        c.fiberCount,
        c.usedFibers,
        c.fromSite,
        c.fromEq,
        c.toSite,
        c.toEq,
        c.spans,
        round(c.routeM, 1),
        round(c.slackM, 1),
        round(c.totalM, 1),
        c.id,
      ]),
    },
    {
      name: "Соединения",
      columns: [
        { header: "Место", width: 22 },
        { header: "Корпус", width: 22 },
        { header: "Вид соединения", width: 18 },
        { header: "Откуда", width: 44 },
        { header: "Куда", width: 44 },
        { header: "Потери, дБ", width: 11 },
        { header: "Кассета", width: 9 },
        { header: "Место в кассете", width: 9 },
        { header: "Дата", width: 12 },
        { header: "Исполнитель", width: 18 },
        { header: "Примечание", width: 30 },
      ],
      rows: conns.map((c) => [
        c.site,
        c.container ? `${c.container}${c.containerKind ? ` (${EQ_KIND[c.containerKind] ?? c.containerKind})` : ""}` : null,
        CONN_KIND[c.kind] ?? c.kind,
        c.aText,
        c.bText,
        c.lossDb,
        c.trayNo,
        c.slotNo,
        c.performedAt,
        c.performedBy,
        c.notes,
      ]),
    },
  ];
  return xlsx(sheets);
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
