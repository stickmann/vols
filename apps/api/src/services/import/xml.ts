/*
 * Небольшой разборщик XML для KML: элементы, атрибуты, текст, CDATA, комментарии и сущности.
 * Префиксы пространств имён отбрасываются (kml:Placemark → Placemark). DTD и внешние сущности
 * не разворачиваются — так нельзя подсунуть «XML-бомбу» или прочитать файл сервера.
 */

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const local = (name: string) => name.slice(name.indexOf(":") + 1);

export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = src.length;
  if (src.charCodeAt(0) === 0xfeff) i = 1;

  while (i < n) {
    const lt = src.indexOf("<", i);
    const top = stack[stack.length - 1]!;
    if (lt < 0) {
      top.text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(src.slice(i, lt));
    i = lt;

    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
    } else if (src.startsWith("<![CDATA[", i)) {
      const end = src.indexOf("]]>", i + 9);
      top.text += src.slice(i + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
    } else if (src.startsWith("<?", i)) {
      const end = src.indexOf("?>", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (src.startsWith("<!", i)) {
      // <!DOCTYPE ...> с возможным внутренним подмножеством [...] — пропускаем целиком.
      let depth = 0;
      let j = i + 2;
      for (; j < n; j++) {
        const c = src[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[i + 1] === "/") {
      const end = src.indexOf(">", i);
      const name = local(src.slice(i + 2, end < 0 ? n : end).trim());
      i = end < 0 ? n : end + 1;
      // Закрываем до совпадающего элемента; лишний закрывающий тег игнорируем.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
    } else {
      // Открывающий тег: ищем конец с учётом кавычек в атрибутах.
      let j = i + 1;
      let quote = "";
      for (; j < n; j++) {
        const c = src[j]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      const raw = src.slice(i + 1, j);
      i = j + 1;
      const selfClosing = raw.endsWith("/");
      const body = selfClosing ? raw.slice(0, -1) : raw;
      const m = /^([^\s/>]+)/.exec(body);
      if (!m) continue;
      const node: XmlNode = { name: local(m[1]!), attrs: {}, children: [], text: "" };
      for (const a of body.slice(m[1]!.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
        node.attrs[local(a[1]!)] = decodeEntities(a[3] ?? a[4] ?? "");
      }
      top.children.push(node);
      if (!selfClosing) stack.push(node);
    }
  }
  return root;
}

/** Первый потомок с именем (на любой глубине, в порядке документа). */
export function find(node: XmlNode, name: string): XmlNode | undefined {
  for (const c of node.children) {
    if (c.name === name) return c;
    const d = find(c, name);
    if (d) return d;
  }
  return undefined;
}

/** Прямой потомок с именем. */
export const child = (node: XmlNode, name: string) => node.children.find((c) => c.name === name);

/** Текст прямого потомка, без пробелов по краям. */
export const childText = (node: XmlNode, name: string) => {
  const t = child(node, name)?.text.trim();
  return t ? t : null;
};
