import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type ExecFn = (file: string, args: string[]) => Promise<unknown>;

const REPORT_DATA = { start: 0x50, end: 0x90 };
const MEASUREMENT = { start: 0x90, end: 0xc0 };

/** SHA-384("rhizo-tee-v1" ‖ 0x00 ‖ lowercased address), zero-padded to the 64-byte SNP report_data field. */
export function reportData(evmAddress: string): Buffer {
  const hash = createHash("sha384")
    .update(Buffer.concat([Buffer.from("rhizo-tee-v1", "utf8"), Buffer.from([0]), Buffer.from(evmAddress.toLowerCase(), "utf8")]))
    .digest();
  return Buffer.concat([hash, Buffer.alloc(64 - hash.length)]);
}

/** Launch measurement of a raw SNP report, hex. */
export function measurementOf(reportHex: string): string {
  return Buffer.from(reportHex, "hex").subarray(MEASUREMENT.start, MEASUREMENT.end).toString("hex");
}

const execFileAsync: ExecFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30_000 }, (err) => (err ? reject(err) : resolve(undefined)));
  });

/** Requests an SNP attestation report at VMPL 0 binding `data`. Resolves `{error}` off-TEE; never throws. */
export async function readSnpReport(data: Buffer, run: ExecFn = execFileAsync): Promise<{ reportHex: string } | { error: string }> {
  let dir: string | undefined;
  try {
    if (data.length !== 64) return { error: `report data must be 64 bytes, got ${data.length}` };
    dir = await mkdtemp("/tmp/rhizo-snp-");
    const reqFile = join(dir, "request.bin");
    const outFile = join(dir, "report.bin");
    await writeFile(reqFile, data);
    await run("snpguest", ["report", outFile, reqFile, "--vmpl", "0"]);
    const report = await readFile(outFile);
    if (report.length < MEASUREMENT.end) return { error: `snp report too short: ${report.length} bytes` };
    if (!report.subarray(REPORT_DATA.start, REPORT_DATA.end).equals(data)) return { error: "snp report_data does not match the request" };
    return { reportHex: report.toString("hex") };
  } catch (err) {
    return { error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
