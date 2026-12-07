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

// ---------------------------------------------------------------- таблицы (Excel, CSV)

export const tableTargets = ["sites", "routes", "equipment", "cables", "connections"] as const;
export type TableTarget = (typeof tableTargets)[number];

export const TABLE_TARGET_LABELS: Record<TableTarget, string> = {
  sites: "Места",
  routes: "Трассы",
  equipment: "Оборудование",
  cables: "Кабели",
  connections: "Соединения",
};

export interface TableField {
  key: string;
  label: string;
  required?: boolean;
  /** Заголовки колонок, по которым поле узнаётся (после нормализации: строчные, ё→е, без знаков). */
  synonyms: string[];
  hint?: string;
}

const F = {
  id: {
    key: "id",
    label: "id",
    synonyms: ["id", "ид", "идентификатор", "uuid"],
    hint: "Строка с id существующего объекта обновляет его",
  },
  kind: { key: "kind", label: "Вид", synonyms: ["вид", "тип", "kind", "категория", "тип объекта"] },
  name: { key: "name", label: "Название", synonyms: ["название", "наименование", "имя", "name", "номер", "обозначение"] },
  status: { key: "status", label: "Статус", synonyms: ["статус", "состояние", "status"] },
  notes: {
    key: "notes",
    label: "Примечание",
    synonyms: ["примечание", "комментарий", "описание", "notes", "comment", "примечания"],
  },
} satisfies Record<string, TableField>;

export const TABLE_FIELDS: Record<TableTarget, TableField[]> = {
  sites: [
    F.kind,
    F.name,
    { key: "address", label: "Адрес", synonyms: ["адрес", "address"] },
    { key: "lat", label: "Широта", synonyms: ["широта", "lat", "latitude", "y"] },
    { key: "lng", label: "Долгота", synonyms: ["долгота", "lng", "lon", "long", "longitude", "x"] },
    {
      key: "coords",
      label: "Координаты одной колонкой",
      synonyms: ["координаты", "coordinates", "coords", "gps", "широта долгота"],
      hint: "«55.7963, 49.1088» — широта, долгота",
    },
    F.status,
    F.notes,
    F.id,
  ],
  routes: [
    F.kind,
    F.name,
    {
      key: "from",
      label: "От места",
      required: true,
      synonyms: ["от", "откуда", "начало", "from", "точка а", "место а", "от места"],
    },
    { key: "to", label: "До места", required: true, synonyms: ["до", "куда", "конец", "to", "точка б", "место б", "до места"] },
    F.status,
    F.notes,
  ],
  equipment: [
    { ...F.kind, hint: "Необязательно: вид берётся из модели" },
    F.name,
    { key: "model", label: "Модель", required: true, synonyms: ["модель", "model", "тип оборудования", "модель оборудования"] },
    {
      key: "site",
      label: "Место",
      required: true,
      synonyms: ["место", "место установки", "site", "опора", "адрес установки", "расположение"],
    },
    { key: "parent", label: "Внутри корпуса", synonyms: ["внутри", "корпус", "в корпусе", "parent", "установлен в"] },
    {
      key: "serial",
      label: "Серийный номер",
      synonyms: ["серийный номер", "серийный", "зав номер", "заводской номер", "serial", "sn", "s n"],
    },
    F.status,
    F.notes,
    F.id,
  ],
  cables: [
    { ...F.name, synonyms: [...F.name.synonyms, "кабель", "название кабеля"] },
    { key: "type", label: "Марка", required: true, synonyms: ["марка", "тип кабеля", "тип", "type", "марка кабеля"] },
    {
      key: "from",
      label: "Начало: место",
      required: true,
      synonyms: ["начало место", "начало", "от", "откуда", "from", "точка а", "место начала"],
    },
    {
      key: "fromEquipment",
      label: "Начало: оборудование",
      synonyms: ["начало оборудование", "оборудование начала", "от оборудования", "муфта начала"],
    },
    {
      key: "to",
      label: "Конец: место",
      required: true,
      synonyms: ["конец место", "конец", "до", "куда", "to", "точка б", "место конца"],
    },
    {
      key: "toEquipment",
      label: "Конец: оборудование",
      synonyms: ["конец оборудование", "оборудование конца", "до оборудования", "муфта конца"],
    },
    F.status,
    F.notes,
    F.id,
  ],
  connections: [
    { key: "site", label: "Место", synonyms: ["место", "site", "опора", "колодец", "место установки"] },
    {
      key: "container",
      label: "Корпус",
      required: true,
      synonyms: ["корпус", "муфта", "кросс", "ящик", "оборудование", "closure", "номер муфты", "название муфты"],
      hint: "Муфта, кросс или абонентский ящик",
    },
    {
      key: "kind",
      label: "Вид соединения",
      synonyms: ["вид соединения", "тип соединения", "вид", "тип", "соединение"],
      hint: "Сварка, механический сплайс, патч-корд; без колонки — по портам",
    },
    {
      key: "a",
      label: "Откуда одной колонкой",
      synonyms: ["откуда", "конец а", "сторона а", "from", "волокно откуда"],
      hint: "${end_hint}",
    },
    {
      key: "aCable",
      label: "Откуда: кабель",
      synonyms: ["кабель а", "кабель 1", "кабель откуда", "откуда кабель", "входящий кабель", "кабель вход"],
    },
    { key: "aModule", label: "Откуда: модуль", synonyms: ["модуль а", "модуль 1", "модуль откуда", "откуда модуль"] },
    {
      key: "aFiber",
      label: "Откуда: волокно",
      synonyms: ["волокно а", "волокно 1", "вол а", "волокно откуда", "откуда волокно", "номер волокна а"],
      hint: "Номер волокна (в модуле, если указан модуль) или порт: «выход 2»",
    },
    { key: "b", label: "Куда одной колонкой", synonyms: ["куда", "конец б", "сторона б", "to", "волокно куда"] },
    {
      key: "bCable",
      label: "Куда: кабель",
      synonyms: ["кабель б", "кабель 2", "кабель куда", "куда кабель", "исходящий кабель", "кабель выход"],
    },
    { key: "bModule", label: "Куда: модуль", synonyms: ["модуль б", "модуль 2", "модуль куда", "куда модуль"] },
    {
      key: "bFiber",
      label: "Куда: волокно",
      synonyms: ["волокно б", "волокно 2", "вол б", "волокно куда", "куда волокно", "номер волокна б"],
    },
    { key: "loss", label: "Потери, дБ", synonyms: ["потери дб", "потери", "затухание", "затухание дб", "loss"] },
    { key: "tray", label: "Кассета", synonyms: ["кассета", "номер кассеты", "tray", "лоток"] },
    { key: "slot", label: "Место в кассете", synonyms: ["место в кассете", "ложемент", "позиция", "slot", "гильза"] },
    { key: "date", label: "Дата", synonyms: ["дата", "дата сварки", "дата монтажа", "date"] },
    { key: "performer", label: "Исполнитель", synonyms: ["исполнитель", "монтажник", "сварщик", "бригада", "performed by"] },
    F.notes,
  ],
};

/** Чего не хватает в сопоставлении колонок листа, чтобы его импортировать. */
export function missingFields(target: TableTarget, mapping: Record<string, number>): string[] {
  const need = TABLE_FIELDS[target].filter((f) => f.required && !(f.key in mapping)).map((f) => f.label);
  if (target === "sites" && !("coords" in mapping) && !("lat" in mapping && "lng" in mapping)) need.push("координаты");
  if (target === "connections") {
    if (!("a" in mapping) && !("aFiber" in mapping)) need.push("откуда");
    if (!("b" in mapping) && !("bFiber" in mapping)) need.push("куда");
  }
  return need;
}

/** Заголовок колонки для сравнения с синонимами. */
export const normalizeHeader = (s: string) =>
  s
    .toLowerCase()
    .replaceAll("ё", "е")
    .replaceAll("№", " номер ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export interface TableSheet {
  name: string;
  headers: string[];
  rows: string[][];
  /** Предложенная цель; null — лист не похож ни на одну таблицу. */
  target: TableTarget | null;
  /** Поле → номер колонки. */
  mapping: Record<string, number>;
}

export interface TableParseResult {
  format: "xlsx" | "csv";
  sheets: TableSheet[];
}

export const tableApplySchema = z.object({
  source: z.string().trim().min(1).max(200),
  status: z.enum(objectStatuses).default("planned"),
  sheets: z
    .array(
      z.object({
        name: z.string().max(200),
        target: z.enum(tableTargets),
        mapping: z.record(z.string(), z.number().int().min(0).max(500)),
        rows: z.array(z.array(z.string().max(4000)).max(500)).max(IMPORT_MAX_ITEMS),
      }),
    )
    .max(20),
});
export type TableApply = z.infer<typeof tableApplySchema>;

export interface TableRowReport {
  sheet: number;
  /** Номер строки в файле (с учётом шапки). */
  row: number;
  status: "update" | "skip" | "error";
  message: string;
}

export interface TableReport {
  /** Есть только у применённого импорта. */
  operationId?: string;
  sheets: { name: string; target: TableTarget; created: number; updated: number; skipped: number; errors: number }[];
  /** Обновления, пропуски и ошибки по строкам (первые 1000). */
  rows: TableRowReport[];
  bbox: [number, number, number, number] | null;
}

/** Поле → колонка по заголовкам; более длинные синонимы важнее («начало оборудование» раньше «начало»). */
export function suggestMapping(target: TableTarget, headers: string[]): Record<string, number> {
  const norm = headers.map(normalizeHeader);
  const mapping: Record<string, number> = {};
  const used = new Set<number>();
  const candidates = TABLE_FIELDS[target]
    .flatMap((f) => f.synonyms.map((s) => ({ field: f.key, syn: normalizeHeader(s) })))
    .sort((a, b) => b.syn.length - a.syn.length);
  // Сначала точные совпадения, потом заголовок, начинающийся с синонима («Широта, °»).
  for (const exact of [true, false]) {
    for (const { field, syn } of candidates) {
      if (field in mapping) continue;
      const i = norm.findIndex((h, j) => !used.has(j) && (exact ? h === syn : syn.length >= 3 && h.startsWith(`${syn} `)));
      if (i >= 0) {
        mapping[field] = i;
        used.add(i);
      }
    }
  }
  return mapping;
}
