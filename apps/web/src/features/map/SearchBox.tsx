import type { SearchHit } from "@vols/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../../api/client.js";
import { cx } from "../../components/ui/index.js";
import { EQUIPMENT_KIND_LABELS, SITE_KIND_LABELS } from "./style.js";

const useSearch = (q: string) =>
  useQuery({
    queryKey: ["search", q],
    queryFn: () => api<SearchHit[]>(`/search?q=${encodeURIComponent(q)}&limit=20`),
    enabled: q.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });

/** Пауза после ввода, чтобы не слать запрос на каждую букву. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function hitTitle(h: SearchHit): string {
  if (h.name) return h.name;
  if (h.type === "site") return h.detail || SITE_KIND_LABELS[h.kind as keyof typeof SITE_KIND_LABELS] || "Место";
  if (h.type === "equipment") return EQUIPMENT_KIND_LABELS[h.kind ?? ""] ?? "Оборудование";
  return h.detail ? `Кабель ${h.detail}` : "Кабель";
}

export function hitSubtitle(h: SearchHit): string {
  switch (h.type) {
    case "site": {
      const kind = SITE_KIND_LABELS[h.kind as keyof typeof SITE_KIND_LABELS] ?? "Место";
      return h.name && h.detail ? `${kind} · ${h.detail}` : kind;
    }
    case "equipment":
      return [EQUIPMENT_KIND_LABELS[h.kind ?? ""], h.detail, h.siteName && `в «${h.siteName}»`].filter(Boolean).join(" · ");
    case "cable":
      return [`Кабель${h.name && h.detail ? ` · ${h.detail}` : ""}`, !h.bbox && "не проложен"].filter(Boolean).join(" · ");
  }
}

const ICONS: Record<SearchHit["type"], string> = { site: "●", equipment: "◆", cable: "〰" };

/**
 * Поиск по объектам сети на карте. «/» или Ctrl+K — перейти в поле,
 * стрелки — выбор, Enter — показать на карте, Esc — закрыть.
 */
export function SearchBox({ onPick }: { onPick: (hit: SearchHit) => void }) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const q = useDebounced(text.trim(), 200);
  const res = useSearch(q);
  const hits = q && text.trim() ? (res.data ?? []) : [];

  useEffect(() => setActive(0), [res.data]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.closest("input, textarea, select, [contenteditable], dialog");
      if ((e.key === "/" && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pick = (h: SearchHit) => {
    onPick(h);
    setOpen(false);
    input.current?.blur();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      if (hits.length) setActive((a) => (a + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
    } else if (e.key === "Enter") {
      const h = hits[active];
      if (h) pick(h);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (open && text) setOpen(false);
      else {
        setText("");
        input.current?.blur();
      }
    }
  };

  const showList = open && text.trim().length > 0;
  return (
    <div className="pointer-events-auto relative w-72 max-w-[calc(100vw-1.5rem)]">
      <input
        ref={input}
        type="search"
        value={text}
        placeholder="Поиск: муфта, опора, адрес, кабель"
        aria-label="Поиск по объектам"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={showList && hits[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm shadow-sm outline-none placeholder:text-slate-400 focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20"
      />
      {showList && (
        <div
          id={listId}
          role="listbox"
          aria-label="Найденные объекты"
          className="absolute inset-x-0 top-10 z-20 max-h-[60vh] overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
        >
          {hits.map((h, i) => (
            <div
              key={h.type + h.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              // mousedown, а не click: иначе поле теряет фокус и список закрывается раньше.
              onMouseDown={(e) => {
                e.preventDefault();
                pick(h);
              }}
              onMouseEnter={() => setActive(i)}
              className={cx("flex cursor-pointer items-start gap-2 px-3 py-1.5", i === active && "bg-slate-100")}
            >
              <span className="mt-0.5 w-4 shrink-0 text-center text-xs text-slate-400" aria-hidden>
                {ICONS[h.type]}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm text-slate-900">{hitTitle(h)}</span>
                <span className="block truncate text-xs text-slate-500">{hitSubtitle(h)}</span>
              </span>
            </div>
          ))}
          {hits.length === 0 && (
            <div className="px-3 py-2 text-sm text-slate-500">
              {res.isError
                ? `Ошибка поиска: ${res.error.message}`
                : res.isFetching || q !== text.trim()
                  ? "Ищем…"
                  : "Ничего не найдено"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
