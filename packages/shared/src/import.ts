import { z } from "zod";
import {
  lngLatSchema,
  objectStatuses,
  routeKinds,
  siteKinds,
  type LngLat,
  type ObjectStatus,
  type RouteKind,
  type SiteKind,
} from "./network.js";

/*
 * Импорт геоданных (KML, KMZ, GeoJSON): разбор файла даёт точки и линии по группам (папкам),
 * пользователь выбирает вид мест и трасс для каждой группы, затем применяет импорт.
 */

export const IMPORT_MAX_ITEMS = 20000;

/** Группа объектов файла: папка KML или слой GeoJSON, отдельно точки и линии. */
export interface ImportGroup {
  key: string;
  label: string;
  geometry: "point" | "line";
  count: number;
  /** Предложенный вид: места для точек, трассы для линий; null — пропустить по умолчанию. */
  suggestedKind: SiteKind | RouteKind | null;
}

export interface ImportPoint {
  /** Номер группы в groups. */
  g: number;
  name: string | null;
  address: string | null;
  notes: string | null;
  position: LngLat;
  /** Вид и статус, если они есть в самом файле (например, в нашей же выгрузке). */
  kind?: SiteKind;
  status?: ObjectStatus;
}

export interface ImportLine {
  g: number;
  name: string | null;
  notes: string | null;
  coordinates: LngLat[];
  kind?: RouteKind;
  status?: ObjectStatus;
}

export interface ImportParseResult {
  format: "kml" | "kmz" | "geojson";
  groups: ImportGroup[];
  points: ImportPoint[];
  lines: ImportLine[];
  /** Что не будет импортировано и почему — для предупреждений в предпросмотре. */
  skipped: { polygons: number; invalid: number; other: number };
  warnings: string[];
}

const optText = (max: number) => z.string().trim().max(max).nullish();

export const importApplySchema = z.object({
  /** Имя файла — для названия операции в корзине. */
  source: z.string().trim().min(1).max(200),
  /** Статус объектов, у которых его нет в файле. */
  status: z.enum(objectStatuses).default("planned"),
  /** Радиус совпадения точек и концов линий с местами, м. */
  snapM: z.number().min(0).max(50).default(3),
  /** Резать линию на трассы в местах, через которые она проходит. */
  splitAtSites: z.boolean().default(true),
  /** Вид мест, создаваемых на концах линий, где места нет. */
  endpointKind: z.enum(siteKinds).default("point"),
  points: z
    .array(
      z.object({
        kind: z.enum(siteKinds),
        name: optText(120),
        address: optText(300),
        notes: optText(2000),
        status: z.enum(objectStatuses).optional(),
        position: lngLatSchema,
      }),
    )
    .max(IMPORT_MAX_ITEMS),
  lines: z
    .array(
      z.object({
        kind: z.enum(routeKinds),
        name: optText(120),
        notes: optText(2000),
        status: z.enum(objectStatuses).optional(),
        coordinates: z.array(lngLatSchema).min(2).max(20000),
      }),
    )
    .max(IMPORT_MAX_ITEMS),
});
export type ImportApply = z.infer<typeof importApplySchema>;

export interface ImportResult {
  operationId: string;
  sitesCreated: number;
  /** Точки, совпавшие с уже существующими местами (не продублированы). */
  sitesMatched: number;
  /** Места, созданные на концах линий. */
  endpointSites: number;
  routesCreated: number;
  /** Пролёты, которые уже есть между теми же местами. */
  routesDuplicate: number;
  /** Линии, от которых ничего не осталось (все точки в одном месте). */
  linesSkipped: number;
  bbox: [number, number, number, number] | null;
}
