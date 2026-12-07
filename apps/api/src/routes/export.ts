import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { sql } from "drizzle-orm";
import { withTenant, type Tx } from "../db/client.js";
import { networkGeoJson, networkKml, networkXlsx } from "../services/export/network.js";

const operatorName = async (tx: Tx) => (await tx.execute<{ name: string }>(sql`SELECT name FROM tenants LIMIT 1`))[0]?.name ?? "";

/** Имя файла: «Сеть <оператор> <дата>.<расширение>». */
const filename = (operator: string, ext: string) =>
  `Сеть ${operator} ${new Date().toISOString().slice(0, 10)}.${ext}`.replace(/[\\/:*?"<>|]+/g, " ");

const attachment = (reply: FastifyReply, type: string, name: string) =>
  reply
    .type(type)
    // ASCII-запасное имя и полное UTF-8 имя по RFC 5987
    .header(
      "content-disposition",
      `attachment; filename="network.${name.split(".").pop()}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );

/** Выгрузка всей сети оператора: GeoJSON, KML и книга Excel. */
export const exportRoutes: FastifyPluginAsync = async (app) => {
  const run = <T>(req: Parameters<typeof app.requireContext>[0], fn: (tx: Tx) => Promise<T>) =>
    withTenant(app.db, app.requireContext(req), fn);

  app.get("/export/network.geojson", async (req, reply) => {
    const { data, op } = await run(req, async (tx) => ({ data: await networkGeoJson(tx), op: await operatorName(tx) }));
    return attachment(reply, "application/geo+json; charset=utf-8", filename(op, "geojson")).send(JSON.stringify(data));
  });
  app.get("/export/network.kml", async (req, reply) => {
    const { data, op } = await run(req, async (tx) => {
      const op = await operatorName(tx);
      return { data: await networkKml(tx, op), op };
    });
    return attachment(reply, "application/vnd.google-earth.kml+xml; charset=utf-8", filename(op, "kml")).send(data);
  });
  app.get("/export/network.xlsx", async (req, reply) => {
    const { data, op } = await run(req, async (tx) => ({ data: await networkXlsx(tx), op: await operatorName(tx) }));
    return attachment(reply, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename(op, "xlsx")).send(
      data,
    );
  });
};
