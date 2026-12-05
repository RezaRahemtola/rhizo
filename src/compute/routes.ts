import { Router } from "express";
import { checkAlephAddress, CREDITS_PER_USD, readCompute } from "./aleph.js";
import { createRateLimiter } from "../gateway/ratelimit.js";
import { log } from "../log.js";

export function computeRoutes(opts: { apiBase: string; fetchFn?: typeof fetch; perMinute?: number; timeoutMs?: number }): Router {
  const router = Router();
  const allow = createRateLimiter(opts.perMinute ?? 30, 60_000);

  router.get("/balance", async (req, res) => {
    if (!allow(req.ip ?? "unknown")) {
      res.status(429).json({ error: "rate limit exceeded" });
      return;
    }
    const address = req.query.address;
    const invalid = checkAlephAddress(address);
    if (invalid) {
      res.status(400).json({ error: invalid });
      return;
    }
    try {
      const c = await readCompute(address as string, opts.apiBase, opts.fetchFn, opts.timeoutMs);
      res.json({
        address,
        credits: c.credits,
        usd: c.credits / CREDITS_PER_USD,
        costPerHourUsd: c.costPerHour / CREDITS_PER_USD,
        runwayDays: c.runwayDays,
      });
    } catch (err) {
      log.error(`[compute] balance read failed: ${err instanceof Error ? err.message : "unknown error"}`);
      res.status(502).json({ error: "Aleph API unavailable" });
    }
  });

  return router;
}
