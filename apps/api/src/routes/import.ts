import { importApplySchema, tableApplySchema } from "@vols/shared";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { withTenant } from "../db/client.js";
import { HttpError } from "../errors.js";
import { applyImport } from "../services/import/apply.js";
import { parseImportFile } from "../services/import/parse.js";
import { applyTable, parseTableFile } from "../services/import/table.js";

/** Файлы геоданных — десятки мегабайт (KML с тысячами опор), применение — такой же JSON. */
const LIMIT = 50 * 1024 * 1024;

export const importRoutes: FastifyPluginAsync = async (app) => {
  // Файл приходит телом запроса как есть (без multipart): имя — в параметре filename.
  app.addContentTypeParser(
    [
      "application/octet-stream",
      "application/vnd.google-earth.kml+xml",
      "application/vnd.google-earth.kmz",
      "application/geo+json",
    ],
    { parseAs: "buffer", bodyLimit: LIMIT },
    (_req, body, done) => done(null, body),
  );

  // Разбор без записи: что в файле и какие виды предложить. Права — как у изменений (проектировщик).
  app.post("/import/parse", { bodyLimit: LIMIT }, async (req) => {
    app.requireContext(req);
    const { filename } = z.object({ filename: z.string().max(300).optional() }).parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "Пришлите файл телом запроса (application/octet-stream)");
    return parseImportFile(req.body, filename);
  });

  app.post("/import/apply", { bodyLimit: LIMIT }, async (req, reply) => {
    const v = importApplySchema.parse(req.body);
    const ctx = app.requireContext(req);
    const r = await withTenant(app.db, ctx, (tx) => applyImport(tx, ctx.tenantId, v));
    return reply.code(201).send(r);
  });

  // Таблицы (Excel, CSV): разбор, проверка без записи и применение.
  app.post("/import/table/parse", { bodyLimit: LIMIT }, async (req) => {
    app.requireContext(req);
    const { filename } = z.object({ filename: z.string().max(300).optional() }).parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "Пришлите файл телом запроса (application/octet-stream)");
    return parseTableFile(req.body, filename ?? "");
  });
  app.post("/import/table/check", { bodyLimit: LIMIT }, async (req) => {
    const v = tableApplySchema.parse(req.body);
    const ctx = app.requireContext(req);
    return withTenant(app.db, ctx, (tx) => applyTable(tx, ctx.tenantId, v, true));
  });
  app.post("/import/table/apply", { bodyLimit: LIMIT }, async (req, reply) => {
    const v = tableApplySchema.parse(req.body);
    const ctx = app.requireContext(req);
    const r = await withTenant(app.db, ctx, (tx) => applyTable(tx, ctx.tenantId, v, false));
    return reply.code(201).send(r);
  });
};
