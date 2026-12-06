import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  certChainUrl,
  expectedReportData,
  hexToBytes,
  parseReport,
  productsOf,
  vcekUrl,
  verifyAttestation,
  type Check,
  type Fetchers,
  type Product,
} from "../../web/src/lib/snp.js";

const root = join(import.meta.dirname, "..", "..");
const spike = JSON.parse(readFileSync(join(root, "tests/fixtures/snp/spike4-report.json"), "utf8")) as {
  evmAddress: string;
  reportHex: string;
  measurement: string;
  messageMeasurements: Record<string, string>;
  attestedLaunchTcb: { bootloader: number; tee: number; snp: number; microcode: number };
};
const snpDir = join(root, "tests/fixtures/snp");
const chains: Record<string, string> = {
  Genoa: readFileSync(join(snpDir, "genoa-cert_chain.pem"), "utf8"),
  Milan: readFileSync(join(snpDir, "milan-cert_chain.pem"), "utf8"),
};
const vcekDer = new Uint8Array(readFileSync(join(snpDir, "genoa-vcek-spike4.der")));
const measurements = Object.values(spike.messageMeasurements);
const itemHash = "13801f" + "0".repeat(52) + "f3fc4a";
const deployer = "0x2382000000000000000000000000000000006803";
const vprogram = { itemHash, sender: deployer, measurements };

function fixtureFetchers(log: string[] = []): Fetchers {
  return {
    certChain: async (product: Product) => {
      log.push(certChainUrl(product));
      const pem = chains[product];
      if (!pem) throw new Error(`no chain for ${product}`);
      return pem;
    },
    vcek: async (url: string) => {
      log.push(url);
      if (!url.includes("/Genoa/")) throw new Error("404");
      return vcekDer;
    },
  };
}

const byId = (checks: Check[]) => Object.fromEntries(checks.map((c) => [c.id, c]));

function withByte(hex: string, offset: number, mutate: (b: number) => number): string {
  const bytes = hexToBytes(hex);
  bytes[offset] = mutate(bytes[offset] as number);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("snp report parsing", () => {
  it("reads the spike report fields", () => {
    const r = parseReport(hexToBytes(spike.reportHex));
    expect(r.version).toBe(5);
    expect(r.vmpl).toBe(0);
    expect(r.debug).toBe(false);
    expect(r.measurementHex).toBe(spike.measurement);
    expect(r.reportedTcb).toEqual(spike.attestedLaunchTcb);
    expect(productsOf(r)).toEqual(["Genoa"]);
    expect(vcekUrl("Genoa", r)).toBe(
      "https://kdsintf.amd.com/vcek/v1/Genoa/14c20492e69ade64158ee166e26cc39ec41243ebefe10859ab7591c0707700b2e1203dbd97a553288c2d931d7ee6a0118d4b677b28bc3e344995a388b7ce0787?blSPL=12&teeSPL=0&snpSPL=28&ucodeSPL=88",
    );
  });

  it("derives the report_data the enclave binds its address with", async () => {
    const r = parseReport(hexToBytes(spike.reportHex));
    expect(await expectedReportData(spike.evmAddress)).toEqual(r.reportData);
  });
});

describe("verifyAttestation", () => {
  const base = { evmAddress: spike.evmAddress, vprogram };

  it("passes all 7 checks on the real spike report, with one chain and one VCEK fetch", async () => {
    const log: string[] = [];
    const checks = await verifyAttestation({ ...base, reportHex: spike.reportHex }, fixtureFetchers(log));
    expect(checks.map((c) => [c.id, c.ok, c.reason])).toEqual(checks.map((c) => [c.id, true, c.reason]));
    expect(checks).toHaveLength(7);
    expect(log).toHaveLength(2);
  });

  it("fails the signature when one measurement byte is flipped", async () => {
    const reportHex = withByte(spike.reportHex, 0x90 + 7, (b) => b ^ 0x01);
    const c = byId(await verifyAttestation({ ...base, reportHex }, fixtureFetchers()));
    expect(c.signature!.ok).toBe(false);
    expect(c.chain!.ok).toBe(true);
    expect(c.vcek!.ok).toBe(true);
  });

  it("fails the binding for another address", async () => {
    const c = byId(
      await verifyAttestation(
        { ...base, evmAddress: "0x0000000000000000000000000000000000000001", reportHex: spike.reportHex },
        fixtureFetchers(),
      ),
    );
    expect(c.binding!.ok).toBe(false);
    expect(c.signature!.ok).toBe(true);
  });

  it("names the message and its publisher, unpinned by default", async () => {
    const c = byId(await verifyAttestation({ ...base, reportHex: spike.reportHex }, fixtureFetchers()));
    expect(c.measurement!.reason).toBe("matches V-PROGRAM 13801f…f3fc4a, published by 0x2382…6803; publisher not pinned");
  });

  it("passes the pinned deployer case-insensitively and fails another publisher", async () => {
    const pinned = byId(await verifyAttestation({ ...base, pinnedSender: deployer.toUpperCase().replace("0X", "0x"), reportHex: spike.reportHex }, fixtureFetchers()));
    expect(pinned.measurement!.ok).toBe(true);
    expect(pinned.measurement!.reason).toMatch(/pinned deployer/);
    const other = byId(
      await verifyAttestation({ ...base, pinnedSender: "0x0000000000000000000000000000000000000002", reportHex: spike.reportHex }, fixtureFetchers()),
    );
    expect(other.measurement!.ok).toBe(false);
    expect(other.measurement!.reason).toMatch(/not by the pinned deployer/);
  });

  it("requires the publisher to be the enclave's credit owner when /api/tee names one", async () => {
    const check = async (extra: { owner?: string; pinnedSender?: string }) =>
      byId(await verifyAttestation({ ...base, ...extra, reportHex: spike.reportHex }, fixtureFetchers())).measurement!;
    const match = await check({ owner: deployer.toUpperCase().replace("0X", "0x") });
    expect(match.ok).toBe(true);
    expect(match.reason).toMatch(/\(enclave's credit owner\)$/);

    const mismatch = await check({ owner: "0x0000000000000000000000000000000000000002" });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toMatch(/not by the enclave's credit owner 0x0000…0002/);

    const absent = await check({});
    expect(absent.ok).toBe(true);
    expect(absent.reason).toMatch(/publisher not pinned$/);

    expect((await check({ owner: "nope" })).ok).toBe(false);
    const both = await check({ owner: deployer, pinnedSender: "0x0000000000000000000000000000000000000002" });
    expect(both.ok).toBe(false);
    expect(both.reason).toMatch(/pinned deployer/);
    expect((await check({ owner: deployer, pinnedSender: deployer })).reason).toMatch(/\(enclave's credit owner, pinned deployer\)$/);
  });

  it("requires the pinned V-PROGRAM item hash when set", async () => {
    const check = async (pinnedItemHash: string) =>
      byId(await verifyAttestation({ ...base, pinnedSender: deployer, pinnedItemHash, reportHex: spike.reportHex }, fixtureFetchers())).measurement!;
    const match = await check(itemHash);
    expect(match.ok).toBe(true);
    expect(match.reason).toMatch(/pinned deployer, pinned V-PROGRAM\)$/);
    const other = await check("ab".repeat(32));
    expect(other.ok).toBe(false);
    expect(other.reason).toMatch(/not the pinned V-PROGRAM abab/);
  });

  it("fails as not pinned when pins are required but missing", async () => {
    const check = async (extra: { pinnedSender?: string; pinnedItemHash?: string }) =>
      byId(await verifyAttestation({ ...base, ...extra, requirePins: true, reportHex: spike.reportHex }, fixtureFetchers())).measurement!;
    const none = await check({});
    expect(none.ok).toBe(false);
    expect(none.reason).toMatch(/^not pinned: this build sets no deployer and no V-PROGRAM item hash/);
    const noHash = await check({ pinnedSender: deployer });
    expect(noHash.ok).toBe(false);
    expect(noHash.reason).toMatch(/^not pinned: this build sets no V-PROGRAM item hash/);
    expect((await check({ pinnedSender: deployer, pinnedItemHash: itemHash })).ok).toBe(true);
  });

  it("requires the report's measurement to equal the proxy's RA-TLS measurement when given", async () => {
    const check = async (proxyMeasurement: string) =>
      byId(await verifyAttestation({ ...base, proxyMeasurement, reportHex: spike.reportHex }, fixtureFetchers())).measurement!;
    expect((await check(spike.measurement.toUpperCase())).ok).toBe(true);
    const other = await check("cd".repeat(48));
    expect(other.ok).toBe(false);
    expect(other.reason).toMatch(/differs from the proxy's RA-TLS measurement/);
  });

  it("fails the VCEK when the report's TCB differs from the certificate's", async () => {
    // snp SPL is byte 6 of reported_tcb (0x186); the stubbed KDS still serves the snp=28 VCEK.
    const reportHex = withByte(spike.reportHex, 0x186, (b) => b + 1);
    const c = byId(await verifyAttestation({ ...base, reportHex }, fixtureFetchers()));
    expect(c.chain!.ok).toBe(true);
    expect(c.vcek!.ok).toBe(false);
    expect(c.vcek!.reason).toMatch(/snp level differs/);
  });

  it("fails the firmware check when the floor is above the report", async () => {
    const tcbFloor = { ...spike.attestedLaunchTcb, bootloader: 13 };
    const c = byId(await verifyAttestation({ ...base, tcbFloor, reportHex: spike.reportHex }, fixtureFetchers()));
    expect(c.firmware!.ok).toBe(false);
    expect(c.firmware!.reason).toMatch(/bootloader 12 < 13/);
  });

  it("never lowers the floor below the built-in default", async () => {
    const tcbFloor = { bootloader: 0, tee: 0, snp: 0, microcode: 0 };
    const reportHex = withByte(spike.reportHex, 0x180, () => 8);
    const c = byId(await verifyAttestation({ ...base, tcbFloor, reportHex }, fixtureFetchers()));
    expect(c.firmware!.ok).toBe(false);
  });

  it("fails the measurement check when the measurement is not published", async () => {
    const c = byId(
      await verifyAttestation({ ...base, vprogram: { ...vprogram, measurements: [spike.messageMeasurements["EPYC-v4"]!] }, reportHex: spike.reportHex }, fixtureFetchers()),
    );
    expect(c.measurement!.ok).toBe(false);
    expect(c.signature!.ok).toBe(true);
  });

  it("reports a measurement-list error as a failed check", async () => {
    const c = byId(await verifyAttestation({ ...base, vprogram: { error: "hash mismatch" }, reportHex: spike.reportHex }, fixtureFetchers()));
    expect(c.measurement!.ok).toBe(false);
    expect(c.measurement!.reason).toMatch(/hash mismatch/);
  });

  it("fails the shape check and the signature when the DEBUG policy bit is set", async () => {
    // Policy is a u64 LE at 0x08; bit 19 lives in byte 0x0A, bit 3.
    const reportHex = withByte(spike.reportHex, 0x0a, (b) => b | 0x08);
    expect(parseReport(hexToBytes(reportHex)).debug).toBe(true);
    const c = byId(await verifyAttestation({ ...base, reportHex }, fixtureFetchers()));
    expect(c.shape!.ok).toBe(false);
    expect(c.shape!.reason).toMatch(/debug/i);
    expect(c.signature!.ok).toBe(false);
  });

  it("fails the chain when the pinned ARK does not match", async () => {
    const f = fixtureFetchers();
    const c = byId(await verifyAttestation({ ...base, reportHex: spike.reportHex }, { ...f, certChain: async () => chains.Milan! }));
    expect(c.chain!.ok).toBe(false);
    expect(c.vcek!.ok).toBe(false);
    expect(c.signature!.ok).toBe(false);
  });

  it("fails every check on a truncated report without fetching", async () => {
    const log: string[] = [];
    const checks = await verifyAttestation({ ...base, reportHex: spike.reportHex.slice(0, 200) }, fixtureFetchers(log));
    expect(checks.every((c) => !c.ok)).toBe(true);
    expect(log).toHaveLength(0);
  });
});
