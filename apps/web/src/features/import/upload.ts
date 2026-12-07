import { ApiError, UNAUTHORIZED_EVENT } from "../../api/client.js";

/** Отправить файл телом запроса как есть: разбор KML, KMZ, GeoJSON, XLSX и CSV — на сервере. */
export async function uploadFile<T>(path: string, file: File): Promise<T> {
  const res = await fetch(`/api/v1${path}?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "x-requested-with": "vols", "content-type": "application/octet-stream" },
    body: file,
  });
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? `Ошибка сервера (${res.status})`, body);
  return body as T;
}
