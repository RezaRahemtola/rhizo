import https from "node:https";
import type { IncomingMessage, Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { corsOriginsFromEnv, createTeeProxy, type Attestation, type TeeProxy } from "../../src/tee-proxy/server.js";
import { spkiSha256 } from "../../src/tee-proxy/verify.js";

const HASH = "27be6abe".padEnd(64, "0");
const FLOOR = { bootloader: 9, tee: 0, snp: 21, microcode: 84 };
const fixture = (name: string) => readFileSync(new URL(`../fixtures/tee-proxy/${name}`, import.meta.url));
const cert = fixture("upstream-cert.pem");
const key = fixture("upstream-key.pem");
const upstreamSpki = spkiSha256(new X509Certificate(cert).raw);

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

let upstream: https.Server;
let upstreamPort: number;
let seen: Seen[] = [];

beforeAll(async () => {
  upstream = https.createServer({ key, cert }, (req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === "/api/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        setTimeout(() => res.end("data: second\n\n"), 300);
        return;
      }
      if (req.url === "/api/own-cors") {
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
        res.end("{}");
        return;
      }
      if (req.url?.startsWith("/api/paid")) {
        res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": "req-b64" });
        res.end(JSON.stringify({ x402: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": "resp-b64" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => upstream.close(r));
});

async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** Sends raw bytes and resolves with whatever the proxy answers before closing. */
function rawRequest(payload: string, endAfterWrite = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const sock = net.connect(Number(port), hostname, () => {
      sock.write(payload);
      if (endAfterWrite) sock.end();
    });
    let out = "";
    sock.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.includes("\r\n\r\n") && !endAfterWrite) sock.end();
    });
    sock.on("close", () => resolve(out));
    sock.on("error", reject);
  });
}

function attestation(spki = upstreamSpki, port?: number): Attestation {
  return {
    itemHash: HASH,
    host: "127.0.0.1",
    port: port ?? upstreamPort,
    measurement: "3aa49b39".padEnd(96, "a"),
    certSpkiSha256: spki,
    tcbFloor: FLOOR,
    certHex: "30",
    reportHex: null,
    verifiedAt: new Date().toISOString(),
  };
}

let proxy: TeeProxy | undefined;
let base = "";

async function startProxy(
  attest: () => Promise<Attestation>,
  extra: {
    minReverifyIntervalMs?: number;
    provenance?: { sourceCommit: string | null; imageSha256: string | null };
    corsOrigins?: string[];
  } = {},
): Promise<TeeProxy> {
  proxy = createTeeProxy({ itemHash: HASH, tcbFloor: FLOOR, attest, retryMinMs: 20, retryMaxMs: 40, reverifyMs: 60_000, ...extra });
  const server: Server = proxy.server;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await proxy.verifyNow();
  return proxy;
}

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  seen = [];
});

describe("tee proxy", () => {
  it("answers 503 while the enclave is unverified and reports why", async () => {
    await startProxy(async () => {
      throw new Error("guest still booting");
    });
    const res = await fetch(`${base}/api/summary`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "enclave not verified" });
    expect(seen).toHaveLength(0);

    const att = await fetch(`${base}/api/tee/attestation`);
    expect(att.status).toBe(200);
    expect(await att.json()).toMatchObject({
      verified: false,
      itemHash: HASH,
      tcbFloor: FLOOR,
      error: "guest still booting",
    });
  });

  it("keeps idle connections open longer than Traefik's idle timeout, headers timeout above it", () => {
    const p = createTeeProxy({ itemHash: HASH, tcbFloor: FLOOR, attest: async () => attestation() });
    expect(p.server.keepAliveTimeout).toBeGreaterThan(90_000);
    expect(p.server.headersTimeout).toBeGreaterThan(p.server.keepAliveTimeout);
  });

  it("retries verification with backoff until it passes", async () => {
    let calls = 0;
    const p = await startProxy(async () => {
      calls++;
      if (calls < 3) throw new Error("booting");
      return attestation();
    });
    await vi.waitFor(() => expect(p.status().verified).toBe(true), { timeout: 2000 });
    expect(calls).toBe(3);
    expect((await fetch(`${base}/api/summary`)).status).toBe(200);
  });

  it("refuses an upstream whose key differs from the pinned one and re-verifies", async () => {
    const attest = vi.fn(async () => attestation("00".repeat(32)));
    await startProxy(attest, { minReverifyIntervalMs: 100 });
    expect(attest).toHaveBeenCalledTimes(1);

    const res = await fetch(`${base}/api/summary`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "enclave not verified" });
    expect(seen).toHaveLength(0);
    await vi.waitFor(() => expect(attest).toHaveBeenCalledTimes(2), { timeout: 1000 });
  });

  it("forwards method, path, query, body and x402 headers, appending X-Forwarded-For", async () => {
    await startProxy(async () => attestation());
    const res = await fetch(`${base}/api/paid/run?x=1&y=2`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "PAYMENT-SIGNATURE": "sig-b64",
        "X-Forwarded-For": "203.0.113.7",
      },
      body: JSON.stringify({ hello: "enclave" }),
    });
    expect(res.status).toBe(402);
    expect(res.headers.get("payment-required")).toBe("req-b64");
    expect(await res.json()).toEqual({ x402: true });

    expect(seen).toHaveLength(1);
    const up = seen[0]!;
    expect(up.method).toBe("POST");
    expect(up.url).toBe("/api/paid/run?x=1&y=2");
    expect(up.body).toBe(JSON.stringify({ hello: "enclave" }));
    expect(up.headers["payment-signature"]).toBe("sig-b64");
    expect(up.headers["x-forwarded-for"]).toMatch(/^203\.0\.113\.7, (::ffff:)?127\.0\.0\.1$/);
    expect(up.headers.host).toBe(`127.0.0.1:${upstreamPort}`);
    expect(up.headers["x-forwarded-host"]).toBe(new URL(base).host);

    const ok = await fetch(`${base}/api/summary`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("payment-response")).toBe("resp-b64");
    expect(seen[1]!.headers["x-forwarded-for"]).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
  });

  it("streams the response as it arrives", async () => {
    await startProxy(async () => attestation());
    const started = Date.now();
    const res = await fetch(`${base}/api/stream`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    expect(Date.now() - started).toBeLessThan(250);
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toBe("data: second\n\n");
  });

  it("serves the last verification at /api/tee/attestation", async () => {
    await startProxy(async () => attestation());
    const res = await fetch(`${base}/api/tee/attestation`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      verified: true,
      itemHash: HASH,
      measurement: "3aa49b39".padEnd(96, "a"),
      certSpkiSha256: upstreamSpki,
      tcbFloor: FLOOR,
    });
    expect(seen).toHaveLength(0);
  });

  it("reports the image provenance, null when not configured", async () => {
    await startProxy(async () => attestation());
    expect(await (await fetch(`${base}/api/tee/attestation`)).json()).toMatchObject({ sourceCommit: null, imageSha256: null });
    await proxy!.close();
    const provenance = { sourceCommit: "c".repeat(40), imageSha256: "d".repeat(64) };
    await startProxy(async () => {
      throw new Error("guest still booting");
    }, { provenance });
    expect(await (await fetch(`${base}/api/tee/attestation`)).json()).toMatchObject({ verified: false, ...provenance });
  });

  it("does not re-verify because of a client's body framing", async () => {
    const attest = vi.fn(async () => attestation());
    await startProxy(attest, { minReverifyIntervalMs: 0 });

    const full = await rawRequest("GET /api/summary HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
    expect(full).toMatch(/^HTTP\/1\.1 200/);
    expect(seen.at(-1)?.body).toBe("hello");

    await rawRequest("POST /api/summary HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\nshort", true);
    await new Promise((r) => setTimeout(r, 150));
    expect(attest).toHaveBeenCalledTimes(1);
    expect(proxy!.status().verified).toBe(true);
  });

  it("re-verifies at most once per interval, counted from the last verification", async () => {
    const dead = await closedPort();
    const attest = vi.fn(async () => attestation(upstreamSpki, dead));
    await startProxy(attest, { minReverifyIntervalMs: 400 });

    expect((await fetch(`${base}/api/summary`)).status).toBe(502);
    expect((await fetch(`${base}/api/summary`)).status).toBe(502);
    await new Promise((r) => setTimeout(r, 150));
    expect(attest).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(attest).toHaveBeenCalledTimes(2), { timeout: 1000 });
    await new Promise((r) => setTimeout(r, 150));
    expect(attest).toHaveBeenCalledTimes(2);
  });

  it("answers 502 on a refused connection, re-verifies once and follows the new target", async () => {
    const dead = await closedPort();
    let calls = 0;
    const attest = vi.fn(async () => (++calls === 1 ? attestation(upstreamSpki, dead) : attestation()));
    const p = await startProxy(attest, { minReverifyIntervalMs: 50 });

    const res = await fetch(`${base}/api/summary`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "enclave unreachable" });
    await vi.waitFor(() => expect(p.status()).toMatchObject({ verified: true, port: upstreamPort }), { timeout: 1000 });
    expect(attest).toHaveBeenCalledTimes(2);
    expect((await fetch(`${base}/api/summary`)).status).toBe(200);
  });
});

describe("tee proxy CORS", () => {
  const SITE = "https://rhizo.reza.dev";
  const EVIL = "https://evil.example";
  const get = (path: string, origin: string) => fetch(`${base}${path}`, { headers: { origin } });

  it("parses CORS_ORIGINS, defaulting to the production site", () => {
    expect(corsOriginsFromEnv(undefined)).toEqual([SITE]);
    expect(corsOriginsFromEnv(" ")).toEqual([SITE]);
    expect(corsOriginsFromEnv("https://a.dev/, http://localhost:5173")).toEqual(["https://a.dev", "http://localhost:5173"]);
  });

  it("allows the configured origin on the attestation, a 503 and a forwarded response", async () => {
    let ok = false;
    await startProxy(async () => {
      if (!ok) throw new Error("booting");
      return attestation();
    });
    const unverified = await get("/api/summary", SITE);
    expect(unverified.status).toBe(503);
    expect(unverified.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(unverified.headers.get("vary")).toBe("Origin");

    const att = await get("/api/tee/attestation", SITE);
    expect(att.headers.get("access-control-allow-origin")).toBe(SITE);

    ok = true;
    await proxy!.verifyNow();
    const fwd = await get("/api/summary", SITE);
    expect(fwd.status).toBe(200);
    expect(fwd.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(fwd.headers.get("access-control-expose-headers")).toBe("payment-required, payment-response");
    expect(fwd.headers.get("vary")).toBe("Origin");

    const own = await get("/api/own-cors", SITE);
    expect(own.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("sends no ACAO to another origin", async () => {
    await startProxy(async () => attestation());
    for (const path of ["/api/tee/attestation", "/api/summary"]) {
      const res = await get(path, EVIL);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("answers preflights for allowed origins only, without contacting the enclave", async () => {
    await startProxy(async () => attestation(), { corsOrigins: [SITE, "http://localhost:5173"] });
    const preflight = (origin: string) =>
      fetch(`${base}/api/chat`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "payment-signature" },
      });
    const res = await preflight("http://localhost:5173");
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("content-type, payment-signature");
    expect(res.headers.get("access-control-expose-headers")).toBe("payment-required, payment-response");

    const denied = await preflight(EVIL);
    expect(denied.status).toBe(204);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(denied.headers.get("access-control-allow-methods")).toBeNull();
    expect(seen).toHaveLength(0);
  });
});
