import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { createIdentity } from "../../src/tee/identity.js";
import { readSnpReport, reportData } from "../../src/tee/report.js";

describe("createIdentity", () => {
  it("returns the checksummed address of its private key", () => {
    const { identity, privateKey } = createIdentity();
    const account = privateKeyToAccount(privateKey);
    expect(identity.evmAddress).toBe(account.address);
    expect(identity.publicKeyHex).toBe(account.publicKey);
    expect(identity.evmAddress).not.toBe(identity.evmAddress.toLowerCase());
    expect(JSON.stringify(identity)).not.toContain(privateKey.slice(2));
  });

  it("creates a fresh key each call", () => {
    expect(createIdentity().privateKey).not.toBe(createIdentity().privateKey);
  });
});

describe("reportData", () => {
  it("is SHA-384 of the domain tag and lowercased address, zero-padded to 64 bytes", () => {
    const data = reportData("0xAbCdEf0123456789ABCDEF0123456789abcdef01");
    expect(data.length).toBe(64);
    expect(data.subarray(0, 48).toString("hex")).toBe(
      "0fbdc123ad325104a66d0ae22f12ce286ebef6e28ca14c13bfe6fbf108d77f3fdb701bab2ba5b07a644a4c8ecef68de9",
    );
    expect(data.subarray(48).equals(Buffer.alloc(16))).toBe(true);
  });
});

describe("readSnpReport", () => {
  it("returns an error when snpguest fails", async () => {
    const res = await readSnpReport(reportData("0x01"), async () => {
      throw new Error("spawn snpguest ENOENT");
    });
    expect(res).toEqual({ error: expect.stringContaining("ENOENT") });
  });

  it("calls snpguest at vmpl 0 and returns the report hex", async () => {
    const data = reportData("0x01");
    const { writeFileSync, readFileSync } = await import("node:fs");
    let call: string[] = [];
    const res = await readSnpReport(data, async (file, args) => {
      call = [file, ...args];
      const report = Buffer.alloc(1184);
      readFileSync(args[2]!).copy(report, 0x50);
      writeFileSync(args[1]!, report);
    });
    expect(call[0]).toBe("snpguest");
    expect(call.slice(1, 2).concat(call.slice(4))).toEqual(["report", "--vmpl", "0"]);
    expect("reportHex" in res && res.reportHex.length).toBe(1184 * 2);
  });

  it("rejects a report whose report_data does not echo the request", async () => {
    const { writeFileSync } = await import("node:fs");
    const res = await readSnpReport(reportData("0x01"), async (_file, args) => {
      writeFileSync(args[1]!, Buffer.alloc(1184));
    });
    expect(res).toEqual({ error: expect.stringContaining("report_data") });
  });
});
