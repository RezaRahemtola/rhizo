import https from "node:https";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const verifyCertificate = vi.fn(async () => "3aa49b39");
vi.mock("@libertai/confidential-inference", async (orig) => ({
  ...(await orig<typeof import("@libertai/confidential-inference")>()),
  verifyCertificate,
}));

const { verifyEnclave } = await import("../../src/tee-proxy/verify.js");

const fixture = (name: string) => readFileSync(new URL(`../fixtures/tee-proxy/${name}`, import.meta.url));

describe("verifyEnclave", () => {
  it("passes the TCB floor and expected measurements to the package on every call", async () => {
    const server = https.createServer({ key: fixture("upstream-key.pem"), cert: fixture("upstream-cert.pem") });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const target = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
    const tcbFloor = { bootloader: 9, tee: 0, snp: 21, microcode: 84 };
    try {
      for (let i = 0; i < 2; i++) {
        const proof = await verifyEnclave(target, ["3aa49b39", "other"], { tcbFloor });
        expect(proof.measurement).toBe("3aa49b39");
        expect(proof.tcbFloor).toEqual(tcbFloor);
      }
      expect(verifyCertificate).toHaveBeenCalledTimes(2);
      for (const call of verifyCertificate.mock.calls as unknown as [Uint8Array, unknown][]) {
        expect(call[1]).toEqual({ measurements: ["3aa49b39", "other"], tcbFloor });
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
