import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Agent } from "undici";
import type { TcbFloor } from "@libertai/confidential-inference";
import { PinMismatchError, UpstreamConnectError, pinnedAgent, type EnclaveProof } from "./verify.js";
import type { Target } from "./locate.js";
import type { Provenance } from "./provenance.js";

export interface Attestation extends EnclaveProof, Target {
  itemHash: string;
}

export interface TeeProxyOptions {
  itemHash: string;
  /** Floor `attest` enforces; reported at the attestation endpoint. */
  tcbFloor: TcbFloor;
  /** Reported at the attestation endpoint; both null when omitted. */
  provenance?: Provenance;
  /** Locates the enclave and proves it; rejects when it cannot. */
  attest: () => Promise<Attestation>;
  reverifyMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  /** Floor between re-verifications triggered by upstream errors; KDS and the scheduler rate-limit. */
  minReverifyIntervalMs?: number;
  log?: (msg: string) => void;
  /** Exact origins (scheme://host[:port]) that may read responses cross-origin. */
  corsOrigins?: string[];
}

export type TeeStatus = Provenance &
  (
    | ({ verified: true } & Attestation)
    | { verified: false; itemHash: string; tcbFloor: TcbFloor; error?: string; lastVerification?: Attestation }
  );

export interface TeeProxy {
  server: http.Server;
  /** Runs one verification (joining one in flight); never rejects. */
  verifyNow(): Promise<void>;
  status(): TeeStatus;
  close(): Promise<void>;
}

const ATTESTATION_PATH = "/api/tee/attestation";
const KEEP_ALIVE_TIMEOUT_MS = 95_000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
const CORS_ALLOW_HEADERS = "content-type, payment-signature";
const CORS_EXPOSE_HEADERS = "payment-required, payment-response";

export const DEFAULT_CORS_ORIGINS = ["https://rhizo.reza.dev"];

export function corsOriginsFromEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CORS_ORIGINS;
  return raw
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function corsHeaders(origin: string | null): Record<string, string> {
  return origin
    ? { "access-control-allow-origin": origin, "access-control-expose-headers": CORS_EXPOSE_HEADERS, vary: "Origin" }
    : {};
}

function json(res: ServerResponse, status: number, body: unknown, origin: string | null): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(origin) });
  res.end(JSON.stringify(body));
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function causedBy(e: unknown, type: abstract new (...args: never[]) => Error): boolean {
  for (let c: unknown = e; c instanceof Error; c = (c as Error).cause) if (c instanceof type) return true;
  return false;
}

function upstreamHeaders(req: IncomingMessage, target: Target): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const connectionTokens = new Set(
    String(req.headers.connection ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase()),
  );
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k) || connectionTokens.has(k)) continue;
    out[k] = v;
  }
  const client = req.socket.remoteAddress ?? "unknown";
  const prior = req.headers["x-forwarded-for"];
  out["x-forwarded-for"] = prior ? `${Array.isArray(prior) ? prior.join(", ") : prior}, ${client}` : client;
  if (!req.headers["x-forwarded-host"] && req.headers.host) out["x-forwarded-host"] = req.headers.host;
  if (!req.headers["x-forwarded-proto"]) out["x-forwarded-proto"] = "http";
  // The attest-agent in the guest receives the request; Host names it, not the public domain.
  out.host = `${target.host}:${target.port}`;
  return out;
}

/** Upstream CORS headers win; ours are added only when the enclave sent no ACAO. */
function downstreamHeaders(headers: IncomingHttpHeaders, origin: string | null): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || HOP_BY_HOP.has(k)) continue;
    out[k] = v;
  }
  if (origin && out["access-control-allow-origin"] === undefined) {
    out["access-control-allow-origin"] = origin;
    out["access-control-expose-headers"] ??= CORS_EXPOSE_HEADERS;
    const vary = out.vary === undefined ? [] : [out.vary].flat();
    if (!vary.some((v) => v.split(",").some((t) => t.trim().toLowerCase() === "origin"))) vary.push("Origin");
    out.vary = vary.join(", ");
  }
  return out;
}

export function createTeeProxy(opts: TeeProxyOptions): TeeProxy {
  const reverifyMs = opts.reverifyMs ?? 10 * 60_000;
  const retryMinMs = opts.retryMinMs ?? 2_000;
  const retryMaxMs = opts.retryMaxMs ?? 60_000;
  const minReverifyIntervalMs = opts.minReverifyIntervalMs ?? 30_000;
  const log = opts.log ?? (() => {});
  const corsOrigins = new Set(opts.corsOrigins ?? DEFAULT_CORS_ORIGINS);

  // Invariant: `agent` is non-null exactly when `current` is, and pins current.certSpkiSha256.
  let current: Attestation | null = null;
  let agent: Agent | null = null;
  let last: Attestation | undefined;
  let lastError: string | undefined = "not verified yet";
  let failures = 0;
  let inflight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;
  let timerDue = Infinity;
  let lastVerifyStarted = -Infinity;
  let closed = false;

  function invalidate(reason: string): void {
    current = null;
    lastError = reason;
    const old = agent;
    agent = null;
    void old?.close().catch(() => {});
  }

  function schedule(ms: number): void {
    clearTimeout(timer);
    timerDue = Infinity;
    if (closed) return;
    timerDue = Date.now() + ms;
    timer = setTimeout(() => void verifyNow(), ms);
  }

  /**
   * Re-verification asked for by an upstream failure: immediate when the last verification
   * started at least one interval ago, else deferred to the end of that interval.
   */
  function requestReverify(): void {
    if (inflight || closed) return;
    const now = Date.now();
    if (now - lastVerifyStarted >= minReverifyIntervalMs) {
      void verifyNow();
      return;
    }
    const due = lastVerifyStarted + minReverifyIntervalMs;
    if (timerDue > due) schedule(due - now);
  }

  function verifyNow(): Promise<void> {
    if (inflight) return inflight;
    clearTimeout(timer);
    timerDue = Infinity;
    lastVerifyStarted = Date.now();
    inflight = (async () => {
      try {
        const a = await opts.attest();
        if (closed) return;
        const old = agent;
        current = a;
        last = a;
        agent = pinnedAgent(a.certSpkiSha256);
        lastError = undefined;
        failures = 0;
        if (old) void old.close().catch(() => {});
        log(`enclave verified: ${a.host}:${a.port} measurement ${a.measurement}`);
        schedule(reverifyMs);
      } catch (e) {
        if (closed) return;
        failures++;
        invalidate(errorMessage(e));
        const wait = Math.min(retryMaxMs, retryMinMs * 2 ** (failures - 1));
        log(`enclave verification failed (${lastError}); retry in ${wait} ms`);
        schedule(wait);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  const provenance: Provenance = opts.provenance ?? { sourceCommit: null, imageSha256: null };

  function status(): TeeStatus {
    return current
      ? { verified: true, ...current, ...provenance }
      : { verified: false, itemHash: opts.itemHash, tcbFloor: opts.tcbFloor, error: lastError, lastVerification: last, ...provenance };
  }

  async function forward(
    req: IncomingMessage,
    res: ServerResponse,
    a: Attestation,
    dispatcher: Agent,
    origin: string | null,
  ) {
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    // Body presence follows the framing headers, which are forwarded as-is: a body dropped
    // while Content-Length is kept makes undici reject the request.
    const hasBody = req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined;
    let up;
    try {
      up = await dispatcher.request({
        origin: `https://${a.host}:${a.port}`,
        path: req.url ?? "/",
        method: (req.method ?? "GET") as "GET",
        headers: upstreamHeaders(req, a),
        body: hasBody ? req : undefined,
        signal: abort.signal,
      });
    } catch (e) {
      if (abort.signal.aborted) return;
      if (causedBy(e, PinMismatchError)) {
        if (current === a) invalidate(errorMessage(e));
        requestReverify();
        return json(res, 503, { error: "enclave not verified" }, origin);
      }
      // Only connect-phase failures say the enclave moved; other errors can be caused by the client.
      if (causedBy(e, UpstreamConnectError)) {
        requestReverify();
        return json(res, 502, { error: "enclave unreachable" }, origin);
      }
      log(`upstream request failed: ${errorMessage(e)}`);
      return json(res, 502, { error: "upstream request failed" }, origin);
    }
    res.writeHead(up.statusCode, downstreamHeaders(up.headers as IncomingHttpHeaders, origin));
    res.flushHeaders();
    await pipeline(up.body, res).catch(() => res.destroy());
  }

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const requested = req.headers.origin;
    const origin = typeof requested === "string" && corsOrigins.has(requested) ? requested : null;
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined) {
      res.writeHead(204, {
        ...corsHeaders(origin),
        ...(origin && {
          "access-control-allow-methods": CORS_ALLOW_METHODS,
          "access-control-allow-headers": CORS_ALLOW_HEADERS,
          "access-control-max-age": "600",
        }),
        vary: "Origin",
      });
      return res.end();
    }
    if (path === ATTESTATION_PATH && (req.method === "GET" || req.method === "HEAD")) {
      return json(res, 200, status(), origin);
    }
    const a = current;
    const dispatcher = agent;
    if (!a || !dispatcher) return json(res, 503, { error: "enclave not verified" }, origin);
    forward(req, res, a, dispatcher, origin).catch((e) => {
      log(`proxy error: ${errorMessage(e)}`);
      if (!res.headersSent) json(res, 502, { error: "proxy error" }, origin);
      else res.destroy();
    });
  });
  // Above Traefik's 90 s idle timeout, so the proxy never closes a connection Traefik is about to reuse.
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000;

  async function close(): Promise<void> {
    closed = true;
    clearTimeout(timer);
    await inflight;
    const old = agent;
    agent = null;
    current = null;
    server.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => (server.listening ? server.close(() => r()) : r())),
      old?.destroy().catch(() => {}),
    ]);
  }

  return { server, verifyNow, status, close };
}
