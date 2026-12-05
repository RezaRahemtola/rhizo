import tls from "node:tls";
import { createHash, X509Certificate } from "node:crypto";
import { Agent } from "undici";
import {
  fetchMessage,
  rawReportFacts,
  verifyCertificate,
  type TcbFloor,
} from "@libertai/confidential-inference";
import type { Target } from "./locate.js";

export const DEFAULT_ALEPH_API = "https://api.aleph.im";
const CONNECT_TIMEOUT_MS = 8000;
const SNP_REPORT_LEN = 1184;
/** Must exceed the app's longest response wait (image generation, IMAGE_TIMEOUT_MS = 300 s). */
const UPSTREAM_HEADERS_TIMEOUT_MS = 330_000;

export interface EnclaveProof {
  measurement: string;
  certSpkiSha256: string;
  /** DER of the RA-TLS certificate; re-verifiable with the package's `verifyCertificate`. */
  certHex: string;
  /** Bare SNP report found inside the certificate, or null when its encoding is not recognised. */
  reportHex: string | null;
  /** Firmware floor the platform was checked against. */
  tcbFloor: TcbFloor;
  verifiedAt: string;
}

export class PinMismatchError extends Error {}
/** Any failure before a pinned socket is handed to undici (refused, unreachable, timeout, reset). */
export class UpstreamConnectError extends Error {}

export function spkiSha256(certDer: Uint8Array): string {
  const spki = new X509Certificate(certDer).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

/** Launch measurements the V-PROGRAM message publishes (one per vCPU type); the message hash is checked. */
export async function expectedMeasurements(itemHash: string, alephApiBase = DEFAULT_ALEPH_API): Promise<string[]> {
  const content = (await fetchMessage(itemHash, { api: alephApiBase })) as {
    verification?: { measurements?: { registers?: { launch?: unknown } }[] };
  };
  const out = (content?.verification?.measurements ?? [])
    .map((m) => m?.registers?.launch)
    .filter((m): m is string => typeof m === "string");
  if (out.length === 0) throw new Error(`${itemHash} publishes no launch measurement`);
  return out;
}

function peerCertificate(target: Target): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      // RA-TLS cert is self-signed: verifyCertificate replaces CA and hostname checks.
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error(`${target.host}:${target.port} timed out`)));
    socket.once("secureConnect", () => {
      const der = socket.getPeerCertificate()?.raw;
      socket.end();
      if (!der?.length) reject(new Error(`${target.host}:${target.port} presented no certificate`));
      else resolve(new Uint8Array(der));
    });
    socket.once("error", reject);
  });
}

/** Locates an OCTET STRING of report length whose decoded measurement matches the verified one. */
function embeddedReport(der: Uint8Array, measurement: string): string | null {
  for (let i = 0; i + 4 + SNP_REPORT_LEN <= der.length; i++) {
    if (der[i] !== 0x04 || der[i + 1] !== 0x82 || der[i + 2] !== 0x04 || der[i + 3] !== 0xa0) continue;
    const report = der.subarray(i + 4, i + 4 + SNP_REPORT_LEN);
    try {
      if (rawReportFacts(report).measurement === measurement) return Buffer.from(report).toString("hex");
    } catch {
      // not a report
    }
  }
  return null;
}

/**
 * Proves the RA-TLS certificate at `target`: AMD chain, non-debug policy, key bound to the
 * report, TCB at or above the floor, measurement one of `expected`. Throws AttestationError otherwise.
 */
export async function verifyEnclave(
  target: Target,
  expected: string[],
  opts: { tcbFloor: TcbFloor },
): Promise<EnclaveProof> {
  const der = await peerCertificate(target);
  const measurement = await verifyCertificate(der, { measurements: expected, tcbFloor: opts.tcbFloor });
  return {
    measurement,
    certSpkiSha256: spkiSha256(der),
    certHex: Buffer.from(der).toString("hex"),
    reportHex: embeddedReport(der, measurement),
    tcbFloor: opts.tcbFloor,
    verifiedAt: new Date().toISOString(),
  };
}

/** undici Agent that hands over a socket only when the peer's SPKI hash equals `pin`. */
export function pinnedAgent(pin: string): Agent {
  return new Agent({
    headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
    // 0 disables the idle-body timer: SSE streams stay quiet between events.
    bodyTimeout: 0,
    connect(options, callback) {
      let settled = false;
      const done = (err: Error | null, socket: tls.TLSSocket | null) => {
        if (settled) return;
        settled = true;
        if (err) {
          socket?.destroy();
          callback(
            err instanceof PinMismatchError ? err : new UpstreamConnectError(err.message, { cause: err }),
            null,
          );
        } else if (socket) callback(null, socket);
      };
      const socket = tls.connect({
        host: options.hostname,
        port: Number(options.port),
        // Trust comes from the SPKI pin below, set by a verified attestation.
        rejectUnauthorized: false,
        ALPNProtocols: ["http/1.1"],
      });
      socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(new Error(`${options.hostname} did not answer in time`), socket));
      socket.once("secureConnect", () => {
        socket.setTimeout(0);
        const der = socket.getPeerCertificate()?.raw;
        if (!der?.length) return done(new PinMismatchError("upstream presented no certificate"), socket);
        const got = spkiSha256(new Uint8Array(der));
        if (got !== pin) return done(new PinMismatchError(`upstream key ${got} is not the attested ${pin}`), socket);
        done(null, socket);
      });
      socket.once("error", (err) => done(err, socket));
    },
  });
}
