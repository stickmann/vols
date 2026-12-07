import type { ImportParseResult } from "@vols/shared";
import type { FeatureCollection } from "geojson";
import { GeoJSONSource, LngLatBounds, Map as MlMap, NavigationControl, setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useMemo, useRef } from "react";
import { basemaps } from "../map/style.js";

setWorkerUrl(workerUrl);

/** Цвета групп в предпросмотре; пропускаемые группы — серые. */
export const GROUP_COLORS = [
  "#2563eb",
  "#ea580c",
  "#16a34a",
  "#9333ea",
  "#dc2626",
  "#0891b2",
  "#ca8a04",
  "#db2777",
  "#4f46e5",
  "#65a30d",
];
export const groupColor = (g: number) => GROUP_COLORS[g % GROUP_COLORS.length]!;
const SKIP_COLOR = "#cbd5e1";

/** Карта предпросмотра импорта: что из файла попадёт в сеть, цветом группы. */
export function PreviewMap({ data, included }: { data: ImportParseResult; included: boolean[] }) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const ready = useRef(false);
  // Действия, пришедшие до загрузки стиля карты.
  const pending = useRef<((m: MlMap) => void)[]>([]);

  const fc = useMemo<FeatureCollection>(
    () => ({
      type: "FeatureCollection",
      features: [
        ...data.lines.map((l) => ({
          type: "Feature" as const,
          geometry: { type: "LineString" as const, coordinates: l.coordinates },
          properties: { g: l.g, name: l.name ?? "" },
        })),
        ...data.points.map((p) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: p.position },
          properties: { g: p.g, name: p.name ?? "" },
        })),
      ],
    }),
    [data],
  );

  // Цвет по группе: выражение match g → цвет (или серый, если группа пропускается).
  const color = useMemo(() => {
    const pairs = data.groups.flatMap((_, g) => [g, included[g] ? groupColor(g) : SKIP_COLOR]);
    return pairs.length ? (["match", ["get", "g"], ...pairs, SKIP_COLOR] as never) : SKIP_COLOR;
  }, [data.groups, included]);

  useEffect(() => {
    if (!el.current) return;
    const map = new MlMap({ container: el.current, style: basemaps()[0]!.style, attributionControl: { compact: true } });
    mapRef.current = map;
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    map.on("load", () => {
      map.addSource("data", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({
        id: "lines",
        type: "line",
        source: "data",
        filter: ["==", ["geometry-type"], "LineString"],
        paint: { "line-width": 2.5, "line-color": SKIP_COLOR },
      });
      map.addLayer({
        id: "points",
        type: "circle",
        source: "data",
        filter: ["==", ["geometry-type"], "Point"],
        paint: { "circle-radius": 4, "circle-color": SKIP_COLOR, "circle-stroke-color": "#fff", "circle-stroke-width": 1 },
      });
      ready.current = true;
      for (const fn of pending.current.splice(0)) fn(map);
    });
    return () => {
      ready.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  const whenReady = (fn: (m: MlMap) => void) => {
    const map = mapRef.current;
    if (!map) return;
    if (ready.current) fn(map);
    else pending.current.push(fn);
  };

  useEffect(
    () =>
      whenReady((map) => {
        (map.getSource("data") as GeoJSONSource).setData(fc);
        const b = new LngLatBounds();
        for (const p of data.points) b.extend(p.position);
        for (const l of data.lines) for (const c of l.coordinates) b.extend(c);
        if (!b.isEmpty()) map.fitBounds(b, { padding: 40, maxZoom: 17, duration: 0 });
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fc],
  );
  useEffect(
    () =>
      whenReady((map) => {
        map.setPaintProperty("lines", "line-color", color);
        map.setPaintProperty("points", "circle-color", color);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [color],
  );

  return <div ref={el} className="h-80 w-full overflow-hidden rounded-lg border border-slate-200 md:h-[28rem]" />;
}
