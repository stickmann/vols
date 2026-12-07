import type { SearchHit } from "@vols/shared";
import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db/client.js";

/**
 * Поиск по объектам сети: места (название, адрес), оборудование (название, серийный номер, модель)
 * и кабели (название, тип). У типичного оператора сотни объектов, поэтому ищем простым
 * сравнением подстрок без отдельного индекса.
 *
 * Запрос разбивается на слова: каждое слово должно найтись в каком-нибудь поле объекта
 * («М-12 Ленина» найдёт муфту М-12 в месте на ул. Ленина). Регистр и ё/е не различаются.
 *
 * Порядок: точное совпадение названия, начало названия, целое слово, начало слова, остальное.
 */
export async function search(tx: Tx, query: string, limit: number): Promise<SearchHit[]> {
  const tokens = normalize(query).split(/\s+/).filter(Boolean).slice(0, 8);
  if (tokens.length === 0) return [];
  const q = tokens.join(" ");

  const norm = (e: SQL) => sql`translate(lower(coalesce(${e}, '')), 'ё', 'е')`;
  // Каждое слово запроса — в одном из полей.
  const matchAll = (fields: SQL[]) => {
    const hay = sql.join(fields.map(norm), sql` || ' ' || `);
    return sql.join(
      tokens.map((t) => sql`strpos(${hay}, ${t}) > 0`),
      sql` AND `,
    );
  };
  // Насколько хорошо запрос совпал с главным полем (меньше — лучше).
  const rank = (title: SQL) => {
    const t = norm(title);
    const words = sql`(' ' || regexp_replace(${t}, '[^[:alnum:]]+', ' ', 'g') || ' ')`;
    return sql`CASE
      WHEN ${t} = ${q} THEN 0
      WHEN left(${t}, ${q.length}) = ${q} THEN 1
      WHEN strpos(${words}, ${` ${q} `}) > 0 THEN 2
      WHEN strpos(${words}, ${` ${q}`}) > 0 THEN 3
      WHEN strpos(${t}, ${q}) > 0 THEN 4
      ELSE 5 END`;
  };

  const rows = await tx.execute<Record<string, unknown>>(sql`
    WITH hits AS (
      SELECT 'site' AS type, s.id, s.kind::text AS kind, s.name, s.address AS detail,
             NULL::text AS site_name, s.id AS site_id,
             ST_X(s.geom) AS lng, ST_Y(s.geom) AS lat, NULL::float8[] AS bbox,
             least(${rank(sql`s.name`)}, ${rank(sql`s.address`)} + 1) AS rank, 1 AS ord
      FROM sites s
      WHERE ${matchAll([sql`s.name`, sql`s.address`])}

      UNION ALL
      SELECT 'equipment', e.id, e.kind::text, e.name, m.name,
             coalesce(s.name, s.address), s.id,
             ST_X(s.geom), ST_Y(s.geom), NULL,
             least(${rank(sql`e.name`)}, ${rank(sql`e.serial`)}, ${rank(sql`m.name`)} + 1), 2
      FROM equipment e
      JOIN equipment_models m ON m.id = e.model_id
      JOIN sites s ON s.id = e.site_id
      WHERE ${matchAll([sql`e.name`, sql`e.serial`, sql`m.name`, sql`s.name`, sql`s.address`])}

      UNION ALL
      SELECT 'cable', c.id, NULL, c.name, t.name,
             NULL, NULL,
             NULL, NULL,
             (SELECT ARRAY[ST_XMin(b), ST_YMin(b), ST_XMax(b), ST_YMax(b)]
              FROM (SELECT ST_Extent(rt.geom)::geometry AS b
                    FROM cable_spans sp
                    JOIN span_routes x ON x.span_id = sp.id
                    JOIN routes rt ON rt.id = x.route_id
                    WHERE sp.cable_id = c.id) e
              WHERE b IS NOT NULL),
             least(${rank(sql`c.name`)}, ${rank(sql`t.name`)} + 1), 3
      FROM cables c
      JOIN cable_types t ON t.id = c.cable_type_id
      WHERE ${matchAll([sql`c.name`, sql`t.name`])}
    )
    SELECT * FROM hits
    ORDER BY rank, ord, lower(coalesce(name, detail, '')), id
    LIMIT ${limit}
  `);

  return rows.map((row) => {
    const lng = row.lng as number | null;
    const lat = row.lat as number | null;
    const bbox = row.bbox as number[] | null;
    return {
      type: row.type as SearchHit["type"],
      id: row.id as string,
      kind: (row.kind as string | null) ?? null,
      name: (row.name as string | null) ?? null,
      detail: (row.detail as string | null) ?? null,
      siteName: (row.site_name as string | null) ?? null,
      siteId: (row.site_id as string | null) ?? null,
      at: lng != null && lat != null ? [lng, lat] : null,
      bbox: bbox ? (bbox.map(Number) as [number, number, number, number]) : null,
    };
  });
}

const normalize = (s: string) => s.toLowerCase().replaceAll("ё", "е").trim();
