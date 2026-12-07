import {
  objectStatuses,
  routeKinds,
  siteKinds,
  type ImportApply,
  type ImportParseResult,
  type ImportResult,
  type ObjectStatus,
  type RouteKind,
  type SiteKind,
} from "@vols/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { api, ApiError, UNAUTHORIZED_EVENT } from "../../api/client.js";
import { Alert, Button, cx, Select } from "../../components/ui/index.js";
import { ROUTE_KIND_LABELS, SITE_KIND_LABELS, STATUS_LABELS } from "../map/style.js";
import { groupColor, PreviewMap } from "./PreviewMap.js";

/** Файл уходит на сервер как есть: разбор KML/KMZ/GeoJSON — там же, где и применение. */
async function parseFile(file: File): Promise<ImportParseResult> {
  const res = await fetch(`/api/v1/import/parse?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "x-requested-with": "vols", "content-type": "application/octet-stream" },
    body: file,
  });
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? `Ошибка сервера (${res.status})`, body);
  return body as unknown as ImportParseResult;
}

const SKIP = "";
const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many}`;
};

export function ImportPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [data, setData] = useState<ImportParseResult | null>(null);
  const [kinds, setKinds] = useState<string[]>([]);
  const [status, setStatus] = useState<ObjectStatus>("planned");
  const [snapM, setSnapM] = useState(3);
  const [splitAtSites, setSplitAtSites] = useState(true);
  const [endpointKind, setEndpointKind] = useState<SiteKind>("point");
  const [busy, setBusy] = useState<"parse" | "apply" | "undo" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [undone, setUndone] = useState(false);
  const [drag, setDrag] = useState(false);

  const reset = () => {
    setFile(null);
    setData(null);
    setResult(null);
    setUndone(false);
    setError(null);
    if (input.current) input.current.value = "";
  };

  const choose = async (f: File | undefined) => {
    if (!f) return;
    reset();
    setFile(f);
    setBusy("parse");
    try {
      const d = await parseFile(f);
      setData(d);
      setKinds(d.groups.map((g) => g.suggestedKind ?? SKIP));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const included = useMemo(() => kinds.map((k) => k !== SKIP), [kinds]);
  const counts = useMemo(() => {
    if (!data) return { points: 0, lines: 0 };
    return {
      points: data.points.filter((p) => included[p.g]).length,
      lines: data.lines.filter((l) => included[l.g]).length,
    };
  }, [data, included]);

  const run = async () => {
    if (!data || !file) return;
    // Вид из самого файла (наша выгрузка) сохраняем, если для группы оставлен предложенный.
    const kindFor = (g: number, own: string | undefined) => (own && kinds[g] === data.groups[g]!.suggestedKind ? own : kinds[g]!);
    const plan: ImportApply = {
      source: file.name,
      status,
      snapM,
      splitAtSites,
      endpointKind,
      points: data.points
        .filter((p) => included[p.g])
        .map((p) => ({
          kind: kindFor(p.g, p.kind) as SiteKind,
          name: p.name,
          address: p.address,
          notes: p.notes,
          status: p.status,
          position: p.position,
        })),
      lines: data.lines
        .filter((l) => included[l.g])
        .map((l) => ({
          kind: kindFor(l.g, l.kind) as RouteKind,
          name: l.name,
          notes: l.notes,
          status: l.status,
          coordinates: l.coordinates,
        })),
    };
    setBusy("apply");
    setError(null);
    try {
      setResult(await api<ImportResult>("/import/apply", { method: "POST", body: plan }));
      void qc.invalidateQueries({ queryKey: ["network"] });
      void qc.invalidateQueries({ queryKey: ["operations"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const undo = async () => {
    if (!result) return;
    setBusy("undo");
    setError(null);
    try {
      await api(`/operations/${result.operationId}/undo`, { method: "POST" });
      setUndone(true);
      void qc.invalidateQueries({ queryKey: ["network"] });
      void qc.invalidateQueries({ queryKey: ["operations"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-6">
      <div>
        <h1 className="text-xl font-semibold">Импорт</h1>
        <p className="text-sm text-slate-500">
          Места и трассы из Google Earth (KML, KMZ), QGIS и других ГИС (GeoJSON). Перед записью — предпросмотр; импорт можно
          отменить из корзины.
        </p>
      </div>

      {!result && (
        <section
          className={cx(
            "rounded-xl border-2 border-dashed bg-white p-6 text-center",
            drag ? "border-brand-500 bg-brand-50" : "border-slate-300",
          )}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            void choose(e.dataTransfer.files[0]);
          }}
        >
          <input
            ref={input}
            type="file"
            accept=".kml,.kmz,.geojson,.json"
            className="hidden"
            onChange={(e) => void choose(e.target.files?.[0])}
            aria-label="Файл для импорта"
          />
          <p className="mb-3 text-sm text-slate-600">
            {busy === "parse" ? `Читаем «${file?.name}»…` : file ? `Файл: ${file.name}` : "Перетащите файл сюда или выберите его"}
          </p>
          <Button variant={file ? "secondary" : "primary"} onClick={() => input.current?.click()} disabled={busy !== null}>
            {file ? "Выбрать другой файл" : "Выбрать файл"}
          </Button>
          <p className="mt-3 text-xs text-slate-400">KML, KMZ или GeoJSON, до 50 МБ</p>
        </section>
      )}

      {error && <Alert>{error}</Alert>}

      {data && !result && (
        <>
          {data.warnings.length > 0 && (
            <Alert tone="warning">
              <ul className="list-disc pl-4">
                {data.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Alert>
          )}
          {data.groups.length === 0 ? (
            <Alert tone="info">В файле нет точек и линий, которые можно импортировать.</Alert>
          ) : (
            <>
              <PreviewMap data={data} included={included} />

              <section className="rounded-xl border border-slate-200 bg-white p-4">
                <h2 className="text-base font-semibold">Что из файла чем станет</h2>
                <p className="mt-1 mb-3 text-sm text-slate-500">
                  Группы — папки KML или слои GeoJSON. Вид предложен по названию группы; проверьте его или исключите группу.
                </p>
                <ul className="divide-y divide-slate-100">
                  {data.groups.map((g, i) => (
                    <li key={g.key} className="flex flex-wrap items-center gap-3 py-2">
                      <span
                        className="h-3 w-3 shrink-0 rounded-full"
                        style={{ background: included[i] ? groupColor(i) : "#cbd5e1" }}
                        aria-hidden
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{g.label}</div>
                        <div className="text-xs text-slate-500">
                          {g.geometry === "point"
                            ? plural(g.count, "точка", "точки", "точек")
                            : plural(g.count, "линия", "линии", "линий")}
                        </div>
                      </div>
                      <Select
                        value={kinds[i]}
                        onChange={(e) => setKinds((k) => k.map((x, j) => (j === i ? e.target.value : x)))}
                        className="w-56!"
                        aria-label={`Вид для группы «${g.label}»`}
                      >
                        <option value={SKIP}>— не импортировать —</option>
                        {g.geometry === "point"
                          ? siteKinds.map((k) => (
                              <option key={k} value={k}>
                                Место: {SITE_KIND_LABELS[k]}
                              </option>
                            ))
                          : routeKinds.map((k) => (
                              <option key={k} value={k}>
                                Трасса: {ROUTE_KIND_LABELS[k]}
                              </option>
                            ))}
                      </Select>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-base font-semibold">Настройки</h2>
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-sm font-medium text-slate-700">Статус объектов</span>
                    <Select value={status} onChange={(e) => setStatus(e.target.value as ObjectStatus)}>
                      {objectStatuses.map((s) => (
                        <option key={s} value={s}>
                          {STATUS_LABELS[s]}
                        </option>
                      ))}
                    </Select>
                    <span className="mt-1 block text-xs text-slate-500">Если статус указан в самом файле, берётся он.</span>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-sm font-medium text-slate-700">Радиус совпадения, м</span>
                    <Select value={String(snapM)} onChange={(e) => setSnapM(Number(e.target.value))}>
                      {[0.5, 1, 3, 5, 10, 20].map((m) => (
                        <option key={m} value={m}>
                          {String(m).replace(".", ",")}
                        </option>
                      ))}
                    </Select>
                    <span className="mt-1 block text-xs text-slate-500">
                      Точка ближе этого к существующему месту не дублирует его; концы и изгибы линий в этом радиусе привязываются
                      к местам.
                    </span>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-sm font-medium text-slate-700">Место на конце линии, где места нет</span>
                    <Select value={endpointKind} onChange={(e) => setEndpointKind(e.target.value as SiteKind)}>
                      {siteKinds.map((k) => (
                        <option key={k} value={k}>
                          {SITE_KIND_LABELS[k]}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="flex items-start gap-2 pt-6 text-sm">
                    <input
                      type="checkbox"
                      checked={splitAtSites}
                      onChange={(e) => setSplitAtSites(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      Резать линии в местах, через которые они проходят
                      <span className="block text-xs text-slate-500">
                        Линия, нарисованная по опорам, станет пролётами между ними.
                      </span>
                    </span>
                  </label>
                </div>
              </section>

              <div className="flex flex-wrap items-center gap-3">
                <Button variant="primary" onClick={run} disabled={busy !== null || counts.points + counts.lines === 0}>
                  {busy === "apply"
                    ? "Импортируем…"
                    : `Импортировать: ${plural(counts.points, "точку", "точки", "точек")}, ${plural(counts.lines, "линию", "линии", "линий")}`}
                </Button>
                <Button variant="ghost" onClick={reset} disabled={busy !== null}>
                  Отмена
                </Button>
              </div>
            </>
          )}
        </>
      )}

      {result && (
        <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="text-base font-semibold">{undone ? "Импорт отменён" : "Импорт выполнен"}</h2>
          {undone ? (
            <p className="text-sm text-slate-600">Всё, что было создано этим импортом, удалено.</p>
          ) : (
            <ul className="space-y-0.5 text-sm text-slate-700">
              <li>
                Создано мест: {result.sitesCreated + result.endpointSites}
                {result.endpointSites > 0 && ` (из них на концах линий: ${result.endpointSites})`}
              </li>
              <li>Создано трасс: {result.routesCreated}</li>
              {result.sitesMatched > 0 && <li>Точек совпало с существующими местами: {result.sitesMatched}</li>}
              {result.routesDuplicate > 0 && <li>Пролётов уже было в сети: {result.routesDuplicate}</li>}
              {result.linesSkipped > 0 && (
                <li className="text-amber-700">Линий пропущено (короче радиуса совпадения): {result.linesSkipped}</li>
              )}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {!undone && result.bbox && (
              <Button variant="primary" onClick={() => navigate(`/map?bbox=${result.bbox!.join(",")}`)}>
                Показать на карте
              </Button>
            )}
            {!undone && (
              <Button onClick={undo} disabled={busy !== null}>
                {busy === "undo" ? "Отменяем…" : "Отменить импорт"}
              </Button>
            )}
            <Button variant="ghost" onClick={reset}>
              Импортировать ещё файл
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
