import {
  IMPORT_MAX_ITEMS,
  objectStatuses,
  routeKinds,
  siteKinds,
  type ImportGroup,
  type ImportLine,
  type ImportParseResult,
  type ImportPoint,
  type LngLat,
  type ObjectStatus,
  type RouteKind,
  type SiteKind,
} from "@vols/shared";
import { HttpError } from "../../errors.js";
import { unzip } from "./unzip.js";
import { child, childText, parseXml, type XmlNode } from "./xml.js";

/*
 * Разбор геофайлов для импорта: KML (Google Earth), KMZ (KML в архиве), GeoJSON (QGIS, наша выгрузка).
 * Объекты группируются по папкам KML или слоям GeoJSON; для каждой группы предлагается вид места или трассы.
 */

type Kind = SiteKind | RouteKind;

/** Угадать вид места по названию группы или объекта. */
export function guessSiteKind(text: string): SiteKind | null {
  const t = text.toLowerCase();
  if (/опор|столб|pole/.test(t)) return "pole";
  if (/колод|люк|manhole|ккс/.test(t)) return "manhole";
  if (/шкаф|cabinet|ящик|орш|шрп/.test(t)) return "cabinet";
  if (/подъезд|ввод|entrance/.test(t)) return "entrance";
  if (/узел|узл|(^|[^а-яё])ус([^а-яё]|$)|\bpop\b|станци|цод|серверн/.test(t)) return "pop";
  if (/дом|здан|building|мкд|house/.test(t)) return "building";
  return null;
}

/** Угадать вид трассы по названию группы. */
export function guessRouteKind(text: string): RouteKind | null {
  const t = text.toLowerCase();
  if (/канализ|кабельн.*канал|ккс|duct/.test(t)) return "duct";
  if (/грунт|земл|ground|бурен|гнб/.test(t)) return "ground";
  if (/фасад|стен|facade/.test(t)) return "facade";
  if (/внутр|подвал|чердак|стояк|indoor/.test(t)) return "indoor";
  if (/воздух|подвес|опор|aerial|(^|[^а-яё])вл([^а-яё]|$)/.test(t)) return "aerial";
  return null;
}

interface RawItem {
  groupKey: string;
  groupLabel: string;
  name: string | null;
  address: string | null;
  notes: string | null;
  kind?: string;
  status?: string;
  geometry: { type: "point"; position: LngLat } | { type: "line"; coordinates: LngLat[] };
}

class Collector {
  items: RawItem[] = [];
  skipped = { polygons: 0, invalid: 0, other: 0 };
  warnings = new Set<string>();
  projected = false;

  /** Координата в WGS84; Web Mercator (метры, EPSG:3857) пересчитываем. */
  coord(x: unknown, y: unknown): LngLat | null {
    const lng = Number(x);
    const lat = Number(y);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    if (Math.abs(lng) <= 180 && Math.abs(lat) <= 90) return [round7(lng), round7(lat)];
    const R = 6378137;
    if (Math.abs(lng) <= Math.PI * R && Math.abs(lat) <= Math.PI * R) {
      this.projected = true;
      return [round7((lng / R) * (180 / Math.PI)), round7((2 * Math.atan(Math.exp(lat / R)) - Math.PI / 2) * (180 / Math.PI))];
    }
    return null;
  }

  add(item: Omit<RawItem, "geometry">, geometry: RawItem["geometry"] | null) {
    if (!geometry) {
      this.skipped.invalid++;
      return;
    }
    if (this.items.length >= IMPORT_MAX_ITEMS) {
      this.warnings.add(
        `В файле больше ${IMPORT_MAX_ITEMS} объектов — импортируются первые ${IMPORT_MAX_ITEMS}. Разделите файл на части.`,
      );
      return;
    }
    if (geometry.type === "line") {
      const coords = dedupe(geometry.coordinates);
      if (coords.length < 2) {
        this.skipped.invalid++;
        return;
      }
      geometry = { type: "line", coordinates: coords };
    }
    this.items.push({ ...item, geometry });
  }

  result(format: ImportParseResult["format"]): ImportParseResult {
    const groups: ImportGroup[] = [];
    const index = new Map<string, number>();
    const points: ImportPoint[] = [];
    const lines: ImportLine[] = [];
    const kindsInGroup = new Map<number, Set<string>>();

    for (const it of this.items) {
      const geometry = it.geometry.type;
      const key = `${geometry}:${it.groupKey}`;
      let g = index.get(key);
      if (g === undefined) {
        g = groups.length;
        index.set(key, g);
        groups.push({ key, label: it.groupLabel, geometry, count: 0, suggestedKind: null });
        kindsInGroup.set(g, new Set());
      }
      groups[g]!.count++;
      const status = (objectStatuses as readonly string[]).includes(it.status ?? "") ? (it.status as ObjectStatus) : undefined;
      if (it.geometry.type === "point") {
        const kind = (siteKinds as readonly string[]).includes(it.kind ?? "") ? (it.kind as SiteKind) : undefined;
        kindsInGroup.get(g)!.add(kind ?? "");
        points.push({ g, name: it.name, address: it.address, notes: it.notes, position: it.geometry.position, kind, status });
      } else {
        const kind = (routeKinds as readonly string[]).includes(it.kind ?? "") ? (it.kind as RouteKind) : undefined;
        kindsInGroup.get(g)!.add(kind ?? "");
        lines.push({ g, name: it.name, notes: it.notes, coordinates: it.geometry.coordinates, kind, status });
      }
    }

    // Предложенный вид: из самих данных (если один на всю группу), иначе по названию группы, иначе по умолчанию.
    groups.forEach((gr, g) => {
      const kinds = [...kindsInGroup.get(g)!];
      const fromData = kinds.length === 1 && kinds[0] ? (kinds[0] as Kind) : null;
      gr.suggestedKind =
        fromData ?? (gr.geometry === "point" ? (guessSiteKind(gr.label) ?? "point") : (guessRouteKind(gr.label) ?? "aerial"));
    });

    if (this.projected) this.warnings.add("Координаты в метрах (Web Mercator) пересчитаны в широту и долготу.");
    if (this.skipped.polygons)
      this.warnings.add(`Пропущено многоугольников: ${this.skipped.polygons} — зоны пока не импортируются.`);
    if (this.skipped.invalid) this.warnings.add(`Пропущено объектов с ошибочными координатами: ${this.skipped.invalid}.`);
    if (this.skipped.other)
      this.warnings.add(`Пропущено объектов другого типа (треки, модели, наложения): ${this.skipped.other}.`);
    return { format, groups, points, lines, skipped: this.skipped, warnings: [...this.warnings] };
  }
}

const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

function dedupe(coords: LngLat[]): LngLat[] {
  const out: LngLat[] = [];
  for (const c of coords) {
    const last = out[out.length - 1];
    if (!last || last[0] !== c[0] || last[1] !== c[1]) out.push(c);
  }
  return out;
}

/** Текст описания: HTML из Google Earth превращаем в обычный текст. */
function plain(html: string | null | undefined, max: number): string | null {
  if (!html) return null;
  const t = html
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
  return t ? t.slice(0, max) : null;
}

const trimTo = (s: unknown, max: number) => {
  if (s == null) return null;
  const t = String(s).trim();
  return t ? t.slice(0, max) : null;
};

const ADDRESS_KEY = /^(address|адрес|addr)$/i;
const NAME_KEYS = ["name", "Name", "NAME", "title", "label", "название", "Название", "номер", "Номер"];
const GROUP_KEYS = ["folder", "layer", "Layer", "group", "type", "kind", "category", "слой", "тип"];

// ---------------------------------------------------------------- KML

function parseKml(text: string, format: "kml" | "kmz"): ImportParseResult {
  const root = parseXml(text);
  const c = new Collector();

  const walk = (node: XmlNode, path: string[]) => {
    for (const ch of node.children) {
      if (ch.name === "Folder" || ch.name === "Document") {
        const name = childText(ch, "name");
        // Документ с именем файла не делаем уровнем папок: это почти всегда «Мои метки.kml».
        walk(ch, ch.name === "Folder" && name ? [...path, name] : path);
      } else if (ch.name === "Placemark") {
        placemark(ch, path);
      } else if (ch.name === "kml") {
        walk(ch, path);
      } else if (/Overlay$|^NetworkLink$/.test(ch.name)) {
        c.skipped.other++;
      }
    }
  };

  const extended = (pm: XmlNode) => {
    const out: Record<string, string> = {};
    const ext = child(pm, "ExtendedData");
    if (!ext) return out;
    for (const d of ext.children) {
      if (d.name === "Data" && d.attrs.name) out[d.attrs.name] = (childText(d, "value") ?? "").trim();
      if (d.name === "SchemaData")
        for (const s of d.children) if (s.name === "SimpleData" && s.attrs.name) out[s.attrs.name] = s.text.trim();
    }
    return out;
  };

  const coords = (node: XmlNode | undefined): LngLat[] | null => {
    const t = node ? childText(node, "coordinates") : null;
    if (!t) return null;
    const out: LngLat[] = [];
    for (const tuple of t.split(/\s+/)) {
      if (!tuple) continue;
      const [x, y] = tuple.split(",");
      const p = c.coord(x, y);
      if (!p) return null;
      out.push(p);
    }
    return out;
  };

  const geometries = (node: XmlNode): XmlNode[] =>
    node.children.flatMap((g) =>
      g.name === "MultiGeometry"
        ? geometries(g)
        : ["Point", "LineString", "LinearRing", "Polygon", "Track", "MultiTrack", "Model"].includes(g.name)
          ? [g]
          : [],
    );

  const placemark = (pm: XmlNode, path: string[]) => {
    const data = extended(pm);
    const addressKey = Object.keys(data).find((k) => ADDRESS_KEY.test(k));
    const base = {
      groupKey: path.join(" / ") || "—",
      groupLabel: path.join(" / ") || "Без папки",
      name: trimTo(childText(pm, "name"), 120),
      address: trimTo(childText(pm, "address") ?? (addressKey ? data[addressKey] : null), 300),
      notes: plain(childText(pm, "description"), 2000),
      // Наша выгрузка KML пишет вид словами — вид из файла берём только из GeoJSON.
    };
    const geoms = geometries(pm);
    if (geoms.length === 0) {
      c.skipped.invalid++;
      return;
    }
    for (const g of geoms) {
      if (g.name === "Point") {
        const p = coords(g);
        c.add(base, p && p.length >= 1 ? { type: "point", position: p[0]! } : null);
      } else if (g.name === "LineString") {
        const p = coords(g);
        c.add(base, p ? { type: "line", coordinates: p } : null);
      } else if (g.name === "Polygon" || g.name === "LinearRing") {
        c.skipped.polygons++;
      } else {
        c.skipped.other++;
      }
    }
  };

  walk(root, []);
  if (!root.children.some((n) => n.name === "kml") && c.items.length === 0) throw new HttpError(422, "Файл не похож на KML");
  return c.result(format);
}

// ---------------------------------------------------------------- GeoJSON

const SITE_LABELS: Record<string, string> = {
  pop: "Узлы связи",
  pole: "Опоры",
  manhole: "Колодцы",
  cabinet: "Шкафы",
  building: "Здания",
  entrance: "Подъезды / вводы",
  point: "Точки",
};
const ROUTE_LABELS: Record<string, string> = {
  aerial: "Трассы: подвес",
  duct: "Трассы: канализация",
  ground: "Трассы: в грунте",
  facade: "Трассы: по фасаду",
  indoor: "Трассы: внутри здания",
};

function parseGeoJson(text: string): ImportParseResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new HttpError(422, "Файл не похож на GeoJSON: ошибка в JSON");
  }
  const c = new Collector();
  const crs = (doc as { crs?: { properties?: { name?: string } } })?.crs?.properties?.name;
  if (crs && !/4326|CRS84/i.test(crs) && !/3857|900913/.test(crs)) {
    c.warnings.add(`Система координат файла «${crs}» не поддерживается — сохраните его в WGS 84 (EPSG:4326).`);
  }

  const feature = (f: {
    geometry?: { type?: string; coordinates?: unknown; geometries?: unknown[] };
    properties?: Record<string, unknown>;
  }) => {
    const props = f.properties ?? {};
    const geom = f.geometry;
    if (!geom) {
      c.skipped.invalid++;
      return;
    }
    // Наша выгрузка: слой и вид объекта уже известны.
    const ours = (props.layer === "site" || props.layer === "route") && typeof props.kind === "string";
    if (props.layer === "cable") {
      c.skipped.other++;
      return;
    }
    const groupProp = GROUP_KEYS.find((k) => typeof props[k] === "string" && props[k]);
    const groupValue = ours ? String(props.kind) : groupProp ? String(props[groupProp]) : "";
    const isLine = /LineString/.test(geom.type ?? "");
    const label = ours
      ? ((props.layer === "site" ? SITE_LABELS : ROUTE_LABELS)[String(props.kind)] ?? String(props.kind))
      : groupValue || (isLine ? "Линии" : "Точки");
    const nameKey = NAME_KEYS.find((k) => props[k] != null && props[k] !== "");
    const addressKey = Object.keys(props).find((k) => ADDRESS_KEY.test(k));
    const base = {
      groupKey: ours ? `${String(props.layer)}:${String(props.kind)}` : groupValue || "—",
      groupLabel: label,
      name: trimTo(nameKey ? props[nameKey] : null, 120),
      address: trimTo(addressKey ? props[addressKey] : null, 300),
      notes: plain(trimTo(props.notes ?? props.description ?? props["описание"], 4000), 2000),
      kind: ours ? String(props.kind) : undefined,
      status: typeof props.status === "string" ? props.status : undefined,
    };

    const pt = (v: unknown) => (Array.isArray(v) ? c.coord(v[0], v[1]) : null);
    const line = (v: unknown): LngLat[] | null => {
      if (!Array.isArray(v)) return null;
      const out: LngLat[] = [];
      for (const p of v) {
        const q = pt(p);
        if (!q) return null;
        out.push(q);
      }
      return out;
    };
    const geometry = (g: { type?: string; coordinates?: unknown; geometries?: unknown[] }) => {
      switch (g.type) {
        case "Point": {
          const p = pt(g.coordinates);
          c.add(base, p ? { type: "point", position: p } : null);
          break;
        }
        case "MultiPoint":
          for (const v of (g.coordinates as unknown[]) ?? []) {
            const p = pt(v);
            c.add(base, p ? { type: "point", position: p } : null);
          }
          break;
        case "LineString": {
          const l = line(g.coordinates);
          c.add(base, l ? { type: "line", coordinates: l } : null);
          break;
        }
        case "MultiLineString":
          for (const v of (g.coordinates as unknown[]) ?? []) {
            const l = line(v);
            c.add(base, l ? { type: "line", coordinates: l } : null);
          }
          break;
        case "Polygon":
        case "MultiPolygon":
          c.skipped.polygons++;
          break;
        case "GeometryCollection":
          for (const sub of g.geometries ?? []) geometry(sub as typeof g);
          break;
        default:
          c.skipped.invalid++;
      }
    };
    geometry(geom);
  };

  const d = doc as { type?: string; features?: unknown[] };
  if (d?.type === "FeatureCollection" && Array.isArray(d.features)) for (const f of d.features) feature(f as never);
  else if (d?.type === "Feature") feature(d as never);
  else if (typeof d?.type === "string" && /Point|LineString|Polygon|GeometryCollection/.test(d.type))
    feature({ geometry: d as never });
  else throw new HttpError(422, "Файл не похож на GeoJSON: нет FeatureCollection");
  return c.result("geojson");
}

// ---------------------------------------------------------------- вход

/** Разобрать файл по содержимому (расширение — только подсказка). */
export function parseImportFile(buf: Buffer, filename = ""): ImportParseResult {
  if (buf.length === 0) throw new HttpError(422, "Файл пустой");
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip) {
    const files = unzip(buf);
    // В KMZ основной документ — doc.kml или первый .kml в корне.
    const names = [...files.keys()].filter((n) => /\.kml$/i.test(n));
    const main = names.find((n) => /^doc\.kml$/i.test(n)) ?? names.sort((a, b) => a.split("/").length - b.split("/").length)[0];
    if (!main) throw new HttpError(422, "В архиве нет файла KML");
    return parseKml(files.get(main)!.toString("utf8"), "kmz");
  }
  const text = buf.toString("utf8");
  const head = text.slice(0, 1000).trimStart().replace(/^﻿/, "");
  if (head.startsWith("{") || /\.(geo)?json$/i.test(filename)) return parseGeoJson(text);
  if (head.startsWith("<")) return parseKml(text, "kml");
  throw new HttpError(422, "Неизвестный формат файла: нужен KML, KMZ или GeoJSON");
}
