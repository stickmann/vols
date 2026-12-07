import {
  TABLE_FIELDS,
  TABLE_TARGET_LABELS,
  suggestMapping,
  tableTargets,
  type ObjectStatus,
  type TableApply,
  type TableParseResult,
  type TableReport,
  type TableTarget,
} from "@vols/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { api } from "../../api/client.js";
import { Alert, Badge, Button, cx, Select } from "../../components/ui/index.js";
import { STATUS_LABELS } from "../map/style.js";
import { uploadFile } from "./upload.js";

interface SheetState {
  target: TableTarget | "";
  mapping: Record<string, number>;
}

const NONE = -1;

/**
 * Импорт таблицы (Excel, CSV): для каждого листа — что это (места, трассы, оборудование, кабели)
 * и какая колонка какому полю соответствует. «Проверить» прогоняет всё без записи и показывает
 * по строкам, что будет создано, обновлено, пропущено или почему не получится.
 */
export function TableImport({ file, onReset }: { file: File; onReset: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [data, setData] = useState<TableParseResult | null>(null);
  const [sheets, setSheets] = useState<SheetState[]>([]);
  const [status, setStatus] = useState<ObjectStatus>("planned");
  const [busy, setBusy] = useState<"parse" | "check" | "apply" | "undo" | null>("parse");
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<TableReport | null>(null);
  const [result, setResult] = useState<TableReport | null>(null);
  const [undone, setUndone] = useState(false);
  const [open, setOpen] = useState(0);

  useEffect(() => {
    let alive = true;
    uploadFile<TableParseResult>("/import/table/parse", file)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setSheets(d.sheets.map((s) => ({ target: s.target ?? "", mapping: s.mapping })));
        setOpen(
          Math.max(
            0,
            d.sheets.findIndex((s) => s.target),
          ),
        );
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => alive && setBusy(null));
    return () => {
      alive = false;
    };
  }, [file]);

  const update = (i: number, s: Partial<SheetState>) => {
    setSheets((all) => all.map((x, j) => (j === i ? { ...x, ...s } : x)));
    setCheck(null);
  };

  const plan = useMemo((): TableApply | null => {
    if (!data) return null;
    return {
      source: file.name,
      status,
      sheets: data.sheets.flatMap((s, i) => {
        const st = sheets[i];
        return st?.target ? [{ name: s.name, target: st.target, mapping: st.mapping, rows: s.rows }] : [];
      }),
    };
  }, [data, sheets, status, file.name]);

  // Обязательные поля каждого выбранного листа сопоставлены.
  const missing = useMemo(() => {
    const out: string[] = [];
    data?.sheets.forEach((s, i) => {
      const st = sheets[i];
      if (!st?.target) return;
      const fields = TABLE_FIELDS[st.target];
      const need = fields.filter((f) => f.required && !(f.key in st.mapping)).map((f) => f.label);
      if (st.target === "sites" && !("coords" in st.mapping) && !("lat" in st.mapping && "lng" in st.mapping))
        need.push("координаты");
      if (need.length) out.push(`«${s.name}»: ${need.join(", ")}`);
    });
    return out;
  }, [data, sheets]);

  const send = async (mode: "check" | "apply") => {
    if (!plan) return;
    setBusy(mode);
    setError(null);
    try {
      const r = await api<TableReport>(`/import/table/${mode}`, { method: "POST", body: plan });
      if (mode === "check") setCheck(r);
      else {
        setResult(r);
        void qc.invalidateQueries({ queryKey: ["network"] });
        void qc.invalidateQueries({ queryKey: ["operations"] });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const undo = async () => {
    if (!result?.operationId) return;
    setBusy("undo");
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

  if (busy === "parse") return <p className="text-sm text-slate-500">Читаем «{file.name}»…</p>;
  if (!data) return error ? <Alert>{error}</Alert> : null;

  if (result) {
    const total = (k: "created" | "updated" | "skipped" | "errors") => result.sheets.reduce((n, s) => n + s[k], 0);
    return (
      <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="text-base font-semibold">{undone ? "Импорт отменён" : "Импорт выполнен"}</h2>
        {undone ? (
          <p className="text-sm text-slate-600">Всё, что было создано и изменено этим импортом, возвращено как было.</p>
        ) : (
          <>
            <ReportTable report={result} />
            {total("errors") > 0 && <RowList report={result} only="error" />}
          </>
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex flex-wrap gap-2">
          {!undone && result.bbox && (
            <Button variant="primary" onClick={() => navigate(`/map?bbox=${result.bbox!.join(",")}`)}>
              Показать на карте
            </Button>
          )}
          {!undone && total("created") + total("updated") > 0 && (
            <Button onClick={undo} disabled={busy !== null}>
              {busy === "undo" ? "Отменяем…" : "Отменить импорт"}
            </Button>
          )}
          <Button variant="ghost" onClick={onReset}>
            Импортировать ещё файл
          </Button>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-4">
      {data.sheets.map((s, i) => {
        const st = sheets[i]!;
        const fields = st.target ? TABLE_FIELDS[st.target] : [];
        return (
          <section key={s.name + i} className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center gap-3 p-4">
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                onClick={() => setOpen(open === i ? -1 : i)}
                aria-expanded={open === i}
              >
                <div className="truncate font-medium">
                  <span className="mr-1 text-slate-400">{open === i ? "▾" : "▸"}</span>
                  {s.name}
                </div>
                <div className="text-xs text-slate-500">
                  строк: {s.rows.length} · колонок: {s.headers.length}
                </div>
              </button>
              <Select
                value={st.target}
                onChange={(e) => {
                  const target = e.target.value as TableTarget | "";
                  update(i, {
                    target,
                    mapping:
                      target === data.sheets[i]!.target
                        ? data.sheets[i]!.mapping
                        : target
                          ? suggestMapping(target, s.headers)
                          : {},
                  });
                }}
                className="w-56!"
                aria-label={`Что в листе «${s.name}»`}
              >
                <option value="">— не импортировать —</option>
                {tableTargets.map((t) => (
                  <option key={t} value={t}>
                    {TABLE_TARGET_LABELS[t]}
                  </option>
                ))}
              </Select>
            </div>

            {open === i && st.target && (
              <div className="space-y-4 border-t border-slate-100 p-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {fields.map((f) => (
                    <label key={f.key} className="block">
                      <span className="mb-1 block text-sm font-medium text-slate-700">
                        {f.label}
                        {f.required && <span className="text-red-600"> *</span>}
                      </span>
                      <Select
                        value={String(st.mapping[f.key] ?? NONE)}
                        onChange={(e) => {
                          const col = Number(e.target.value);
                          const mapping = { ...st.mapping };
                          if (col === NONE) delete mapping[f.key];
                          else mapping[f.key] = col;
                          update(i, { mapping });
                        }}
                      >
                        <option value={NONE}>—</option>
                        {s.headers.map((h, c) => (
                          <option key={c} value={c}>
                            {h || `Колонка ${c + 1}`}
                          </option>
                        ))}
                      </Select>
                      {f.hint && <span className="mt-0.5 block text-xs text-slate-500">{f.hint}</span>}
                    </label>
                  ))}
                </div>
                <Preview headers={fields.filter((f) => f.key in st.mapping)} mapping={st.mapping} rows={s.rows.slice(0, 5)} />
              </div>
            )}
          </section>
        );
      })}

      <section className="flex flex-wrap items-end gap-4 rounded-xl border border-slate-200 bg-white p-4">
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">Статус, если в таблице его нет</span>
          <Select value={status} onChange={(e) => (setStatus(e.target.value as ObjectStatus), setCheck(null))} className="w-48!">
            {Object.entries(STATUS_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </label>
        <p className="max-w-md text-xs text-slate-500">
          Места, трассы и оборудование в строках ищутся по id или названию (места — ещё по адресу). Строка с id существующего
          объекта обновляет его. Кабель прокладывается по трассам между началом и концом.
        </p>
      </section>

      {missing.length > 0 && <Alert tone="warning">Не выбраны обязательные колонки: {missing.join("; ")}</Alert>}
      {error && <Alert>{error}</Alert>}

      {check && (
        <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="text-base font-semibold">Проверка: что будет при импорте</h2>
          <ReportTable report={check} />
          <RowList report={check} />
        </section>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {!check ? (
          <Button
            variant="primary"
            onClick={() => send("check")}
            disabled={busy !== null || !plan?.sheets.length || missing.length > 0}
          >
            {busy === "check" ? "Проверяем…" : "Проверить"}
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={() => send("apply")}
            disabled={busy !== null || check.sheets.every((s) => s.created + s.updated === 0)}
          >
            {busy === "apply"
              ? "Импортируем…"
              : check.sheets.some((s) => s.errors)
                ? "Импортировать без строк с ошибками"
                : "Импортировать"}
          </Button>
        )}
        <Button variant="ghost" onClick={onReset} disabled={busy !== null}>
          Отмена
        </Button>
      </div>
    </div>
  );
}

function Preview({
  headers,
  mapping,
  rows,
}: {
  headers: { key: string; label: string }[];
  mapping: Record<string, number>;
  rows: string[][];
}) {
  if (!headers.length || !rows.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-xs">
        <thead>
          <tr className="text-left text-slate-500">
            {headers.map((h) => (
              <th key={h.key} className="px-2 py-1 font-medium whitespace-nowrap">
                {h.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              {headers.map((h) => (
                <td key={h.key} className="max-w-48 truncate px-2 py-1 whitespace-nowrap text-slate-700">
                  {r[mapping[h.key]!] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-slate-400">Первые строки листа — как они будут прочитаны.</p>
    </div>
  );
}

function ReportTable({ report }: { report: TableReport }) {
  return (
    <table className="text-sm">
      <thead>
        <tr className="text-left text-xs text-slate-500">
          <th className="py-1 pr-4 font-medium">Лист</th>
          <th className="py-1 pr-4 font-medium">Создать</th>
          <th className="py-1 pr-4 font-medium">Обновить</th>
          <th className="py-1 pr-4 font-medium">Уже есть</th>
          <th className="py-1 font-medium">Ошибки</th>
        </tr>
      </thead>
      <tbody>
        {report.sheets.map((s) => (
          <tr key={s.name} className="border-t border-slate-100">
            <td className="py-1 pr-4">
              {s.name} <span className="text-xs text-slate-400">({TABLE_TARGET_LABELS[s.target].toLowerCase()})</span>
            </td>
            <td className="py-1 pr-4 tabular-nums">{s.created}</td>
            <td className="py-1 pr-4 tabular-nums">{s.updated}</td>
            <td className="py-1 pr-4 tabular-nums">{s.skipped}</td>
            <td className={cx("py-1 tabular-nums", s.errors > 0 && "font-semibold text-red-600")}>{s.errors}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const STATUS_BADGE = { error: ["amber", "ошибка"], update: ["brand", "обновить"], skip: ["slate", "уже есть"] } as const;

function RowList({ report, only }: { report: TableReport; only?: "error" }) {
  const [filter, setFilter] = useState<"error" | "all">(only ?? "error");
  const rows = report.rows.filter((r) => filter === "all" || r.status === "error");
  if (report.rows.length === 0) return <p className="text-sm text-green-700">Ошибок нет.</p>;
  return (
    <div>
      {!only && (
        <div className="mb-2 flex gap-2 text-sm">
          <Button size="sm" variant={filter === "error" ? "secondary" : "ghost"} onClick={() => setFilter("error")}>
            Только ошибки
          </Button>
          <Button size="sm" variant={filter === "all" ? "secondary" : "ghost"} onClick={() => setFilter("all")}>
            Все замечания
          </Button>
        </div>
      )}
      {rows.length === 0 ? (
        <p className="text-sm text-green-700">Ошибок нет.</p>
      ) : (
        <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 text-sm">
          {rows.map((r, i) => (
            <li key={i} className="flex items-start gap-2 px-3 py-1.5">
              <Badge tone={STATUS_BADGE[r.status][0]}>{STATUS_BADGE[r.status][1]}</Badge>
              <span className="shrink-0 text-xs text-slate-500 tabular-nums">
                {report.sheets[r.sheet]?.name ?? ""}, стр. {r.row}
              </span>
              <span className="min-w-0">{r.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
