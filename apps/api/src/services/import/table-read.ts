import { HttpError } from "../../errors.js";
import { unzip } from "./unzip.js";
import { find, parseXml, type XmlNode } from "./xml.js";

/*
 * Чтение таблиц для импорта: XLSX (все листы) и CSV. Значения — строки, как их видит человек;
 * числа XLSX — в обычной записи (55.7962), даты не преобразуются (для импорта сети они не нужны).
 */

export interface RawSheet {
  name: string;
  /** Все непустые строки, первая — шапка. */
  rows: string[][];
}

const colIndex = (ref: string) => {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** Весь текст узла и потомков (строка с форматированием — набор <r><t>…</t></r>). */
const allText = (n: XmlNode): string => (n.name === "t" ? n.text : "") + n.children.map(allText).join("");

function trimRows(rows: string[][]): string[][] {
  const out = rows.map((r) => {
    const c = r.map((v) => (v ?? "").trim());
    while (c.length && c[c.length - 1] === "") c.pop();
    return c;
  });
  return out.filter((r) => r.length > 0);
}

export function readXlsx(buf: Buffer): RawSheet[] {
  const files = unzip(buf);
  const text = (name: string) => files.get(name)?.toString("utf8");
  const wb = text("xl/workbook.xml");
  if (!wb) throw new HttpError(422, "Файл не похож на книгу Excel (.xlsx)");

  const shared: string[] = [];
  const ss = text("xl/sharedStrings.xml");
  if (ss) for (const si of parseXml(ss).children[0]?.children ?? []) if (si.name === "si") shared.push(allText(si));

  // Листы: имя → путь через связи книги.
  const rels = new Map<string, string>();
  const relXml = text("xl/_rels/workbook.xml.rels");
  if (relXml) {
    for (const r of parseXml(relXml).children[0]?.children ?? []) {
      const target = r.attrs.Target ?? "";
      rels.set(r.attrs.Id ?? "", target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`);
    }
  }
  const sheetsNode = find(parseXml(wb), "sheets");
  const out: RawSheet[] = [];
  (sheetsNode?.children ?? []).forEach((s, i) => {
    if (s.name !== "sheet") return;
    const path = rels.get(s.attrs.id ?? "") ?? `xl/worksheets/sheet${i + 1}.xml`;
    const xml = text(path);
    if (!xml) return;
    const data = find(parseXml(xml), "sheetData");
    const rows: string[][] = [];
    for (const row of data?.children ?? []) {
      if (row.name !== "row") continue;
      const cells: string[] = [];
      let next = 0;
      for (const c of row.children) {
        if (c.name !== "c") continue;
        const idx = c.attrs.r ? colIndex(c.attrs.r) : next;
        next = idx + 1;
        const v = c.children.find((x) => x.name === "v")?.text ?? "";
        let value: string;
        switch (c.attrs.t) {
          case "s":
            value = shared[Number(v)] ?? "";
            break;
          case "inlineStr":
            value = allText(c.children.find((x) => x.name === "is") ?? { name: "", attrs: {}, children: [], text: "" });
            break;
          case "b":
            value = v === "1" ? "да" : "нет";
            break;
          default:
            // Числа Excel хранит как 55.796199999999999 — убираем хвост представления double.
            value = v && /^-?\d+(\.\d+)?(E[+-]?\d+)?$/i.test(v) ? String(Number(Number(v).toPrecision(12))) : v;
        }
        if (idx < 500) cells[idx] = value;
      }
      rows.push(Array.from(cells, (x) => x ?? ""));
    }
    out.push({ name: s.attrs.name ?? `Лист ${i + 1}`, rows: trimRows(rows) });
  });
  return out;
}

/** CSV: UTF-8 или Windows-1251 (так сохраняет русский Excel), разделитель ; , или табуляция. */
export function readCsv(buf: Buffer, name: string): RawSheet {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder("windows-1251").decode(buf);
  }
  text = text.replace(/^﻿/, "");
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delim = [";", "\t", ","].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return { name, rows: trimRows(rows) };
}

export function readTable(buf: Buffer, filename: string): { format: "xlsx" | "csv"; sheets: RawSheet[] } {
  if (buf.length === 0) throw new HttpError(422, "Файл пустой");
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip) return { format: "xlsx", sheets: readXlsx(buf) };
  if (buf.readUInt32LE(0) === 0xe011cfd0)
    throw new HttpError(422, "Старый формат Excel (.xls) не поддерживается — сохраните файл как .xlsx");
  return { format: "csv", sheets: [readCsv(buf, filename.replace(/\.[^.]+$/, "") || "Таблица")] };
}
