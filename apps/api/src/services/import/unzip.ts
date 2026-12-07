import { inflateRawSync } from "node:zlib";
import { HttpError } from "../../errors.js";

/**
 * Чтение ZIP (для KMZ) по центральному каталогу: работает и с архивами, где размеры
 * записаны после данных (флаг 3). Поддерживаются методы stored и deflate.
 * Размер распакованного ограничен — защита от «ZIP-бомбы».
 */
export function unzip(buf: Buffer, maxTotal = 200 * 1024 * 1024): Map<string, Buffer> {
  // Конец центрального каталога ищем с конца (после него может быть комментарий до 64 КБ).
  let eocd = -1;
  for (let p = buf.length - 22; p >= Math.max(0, buf.length - 22 - 65535); p--) {
    if (buf.readUInt32LE(p) === 0x06054b50) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new HttpError(422, "Файл не похож на архив KMZ");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new HttpError(422, "Архив KMZ повреждён");
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;

    total += size;
    if (total > maxTotal) throw new HttpError(413, "Архив слишком большой после распаковки");
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50)
      throw new HttpError(422, "Архив KMZ повреждён");
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(start, start + packed);
    if (method === 0) out.set(name, Buffer.from(raw));
    else if (method === 8) {
      try {
        out.set(name, inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }));
      } catch {
        throw new HttpError(422, "Архив KMZ повреждён");
      }
    }
    // Другие методы сжатия в KMZ не встречаются — пропускаем файл.
  }
  return out;
}
