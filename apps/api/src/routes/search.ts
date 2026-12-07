import { searchQuerySchema } from "@vols/shared";
import type { FastifyPluginAsync } from "fastify";
import { withTenant } from "../db/client.js";
import { search } from "../services/search.js";

export const searchRoutes: FastifyPluginAsync = async (app) => {
  app.get("/search", (req) => {
    const { q, limit } = searchQuerySchema.parse(req.query);
    return withTenant(app.db, app.requireContext(req), (tx) => search(tx, q, limit));
  });
};
