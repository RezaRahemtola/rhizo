// AMD SEV-SNP attestation report checks, run with WebCrypto. Pure: network access comes in through `Fetchers`.
// Offsets: AMD SEV-SNP ABI spec, ATTESTATION_REPORT structure.
import "reflect-metadata";
import { PemConverter, X509Certificate } from "@peculiar/x509";
import { bytesToHex, hexToBytes } from "./hex.js";

export { bytesToHex, hexToBytes };

export type Product = "Milan" | "Genoa" | "Turin";
export type Tcb = { bootloader: number; tee: number; snp: number; microcode: number; fmc?: number };
export type CheckId = "shape" | "binding" | "measurement" | "firmware" | "chain" | "vcek" | "signature";
export type Check = { id: CheckId; label: string; ok: boolean; reason: string };

export const REPORT_LEN = 1184;
const SIGNED_END = 0x2a0;
const SIG_COMPONENT_LEN = 72;
const P384_LEN = 48;
const DEBUG_POLICY_BIT = 19n;

/**
 * Genoa's network floor (the deploy pins a Genoa node), applied to every product.
 * An API floor can raise each field but never lower it.
 */
export const DEFAULT_TCB_FLOOR: Tcb = { bootloader: 9, tee: 0, snp: 21, microcode: 84 };

/**
 * SHA-256 of each product's ARK (DER), the self-signed root the whole chain hangs from.
 * Taken from https://kdsintf.amd.com/vcek/v1/Genoa/cert_chain and https://kdsintf.amd.com/vcek/v1/Milan/cert_chain.
 * Turin has no pinned root, so a Turin report fails the chain check.
 */
export const ARK_SHA256: Partial<Record<Product, string>> = {
  Genoa: "4c6598d19c18719c5dfd4a7d335f674e5bfe1d8f800cea2cf270c10d103db2f1",
  Milan: "69d063b45344d26a2e94e1f4210de49ef555308287d4c174445c95639a540bcd",
};

const KDS = "https://kdsintf.amd.com/vcek/v1";

export type Fetchers = {
  /** PEM text of `certChainUrl(product)`: ASK then ARK. */
  certChain: (product: Product) => Promise<string>;
  /** DER bytes of a VCEK URL from `vcekUrl`. */
  vcek: (url: string) => Promise<Uint8Array>;
};

export type SnpReport = {
  bytes: Uint8Array;
  version: number;
  policy: bigint;
  debug: boolean;
  vmpl: number;
  reportData: Uint8Array;
  measurementHex: string;
  /** Raw reported_tcb; field layout depends on the product. */
  reportedTcbRaw: Uint8Array;
  reportedTcb: Tcb;
  chipId: Uint8Array;
  cpuid?: { family: number; model: number };
};


const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Milan and Genoa: bootloader 0, tee 1, snp 6, microcode 7. Turin: fmc 0, bootloader 1, tee 2, snp 3, microcode 7. */
function tcbOf(raw: Uint8Array, product: Product | undefined): Tcb {
  if (product === "Turin") return { fmc: raw[0]!, bootloader: raw[1]!, tee: raw[2]!, snp: raw[3]!, microcode: raw[7]! };
  return { bootloader: raw[0]!, tee: raw[1]!, snp: raw[6]!, microcode: raw[7]! };
}

function productOfCpuid(cpuid: { family: number; model: number } | undefined): Product | undefined {
  if (!cpuid) return undefined;
  if (cpuid.family === 0x19 && cpuid.model <= 0x0f) return "Milan";
  if (cpuid.family === 0x19 && cpuid.model >= 0x10 && cpuid.model <= 0x1f) return "Genoa";
  if (cpuid.family === 0x1a) return "Turin";
  return undefined;
}

/** Throws when the input is not exactly one report. */
export function parseReport(bytes: Uint8Array): SnpReport {
  if (bytes.length !== REPORT_LEN) throw new Error(`report is ${bytes.length} bytes, expected ${REPORT_LEN}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(0x00, true);
  const policy = view.getBigUint64(0x08, true);
  // CPUID fields exist from version 3; firmware may leave them zero.
  const cpuid = version >= 3 && bytes[0x188] !== 0 ? { family: bytes[0x188]!, model: bytes[0x189]! } : undefined;
  const reportedTcbRaw = bytes.slice(0x180, 0x188);
  return {
    bytes,
    version,
    policy,
    debug: ((policy >> DEBUG_POLICY_BIT) & 1n) === 1n,
    vmpl: view.getUint32(0x30, true),
    reportData: bytes.slice(0x50, 0x90),
    measurementHex: bytesToHex(bytes.slice(0x90, 0xc0)),
    reportedTcbRaw,
    reportedTcb: tcbOf(reportedTcbRaw, productOfCpuid(cpuid)),
    chipId: bytes.slice(0x1a0, 0x1e0),
    cpuid,
  };
}

/** Products to try, in order: the CPUID one, or Genoa then Milan when the report carries no CPUID. */
export function productsOf(report: SnpReport): Product[] {
  if (!report.cpuid) return ["Genoa", "Milan"];
  const p = productOfCpuid(report.cpuid);
  return p ? [p] : [];
}

/** SHA-384("rhizo-tee-v1" ‖ 0x00 ‖ lowercase address), zero-padded to 64 bytes. */
export async function expectedReportData(evmAddress: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const input = new Uint8Array([...enc.encode("rhizo-tee-v1"), 0, ...enc.encode(evmAddress.toLowerCase())]);
  const out = new Uint8Array(64);
  out.set(new Uint8Array(await crypto.subtle.digest("SHA-384", input)));
  return out;
}

const TCB_FIELDS = ["bootloader", "tee", "snp", "microcode"] as const;

/** Floor fields that `tcb` is below, as "field have < want". */
export function tcbShortfalls(tcb: Tcb, floor: Tcb): string[] {
  return TCB_FIELDS.filter((f) => tcb[f] < floor[f]).map((f) => `${f} ${tcb[f]} < ${floor[f]}`);
}

/** Per field, the higher of the default floor and the given one; non-integer values are ignored. */
export function effectiveFloor(given?: Partial<Tcb>): Tcb {
  const out = { ...DEFAULT_TCB_FLOOR };
  for (const f of TCB_FIELDS) {
    const v = given?.[f];
    if (typeof v === "number" && Number.isSafeInteger(v) && v > out[f]) out[f] = v;
  }
  return out;
}

export const certChainUrl = (product: Product) => `${KDS}/${product}/cert_chain`;

export function vcekUrl(product: Product, report: SnpReport): string {
  const tcb = tcbOf(report.reportedTcbRaw, product);
  const chip = bytesToHex(product === "Turin" ? report.chipId.slice(0, 8) : report.chipId);
  const fmc = product === "Turin" ? `fmcSPL=${tcb.fmc}&` : "";
  return `${KDS}/${product}/${chip}?${fmc}blSPL=${tcb.bootloader}&teeSPL=${tcb.tee}&snpSPL=${tcb.snp}&ucodeSPL=${tcb.microcode}`;
}

const isRsaPssSha384 = (c: X509Certificate) => {
  const a = c.signatureAlgorithm as { name?: string; hash?: { name?: string } };
  return a.name === "RSA-PSS" && a.hash?.name === "SHA-384";
};

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

/** ASK of a KDS cert_chain whose ARK is the pinned root; throws with a short reason otherwise. */
export async function verifyChain(pem: string, product: Product): Promise<X509Certificate> {
  const pinned = ARK_SHA256[product];
  if (!pinned) throw new Error(`no pinned AMD root for ${product}`);
  const ders = PemConverter.decode(pem);
  if (ders.length !== 2) throw new Error(`cert_chain has ${ders.length} certificates, expected 2`);
  const [ask, ark] = ders.map((d) => new X509Certificate(d)) as [X509Certificate, X509Certificate];
  if ((await sha256Hex(ark.rawData)) !== pinned) throw new Error(`ARK is not AMD's pinned ${product} root`);
  if (!isRsaPssSha384(ark) || !(await ark.verify({ signatureOnly: true }))) throw new Error("ARK is not validly self-signed");
  if (!isRsaPssSha384(ask) || !(await ask.verify({ publicKey: ark.publicKey, signatureOnly: true })))
    throw new Error("ASK is not signed by the ARK");
  return ask;
}

const OID_HWID = "1.3.6.1.4.1.3704.1.4";
const OID_TCB: Record<keyof Tcb, string> = {
  bootloader: "1.3.6.1.4.1.3704.1.3.1",
  tee: "1.3.6.1.4.1.3704.1.3.2",
  snp: "1.3.6.1.4.1.3704.1.3.3",
  microcode: "1.3.6.1.4.1.3704.1.3.8",
  fmc: "1.3.6.1.4.1.3704.1.3.9",
};

/** Small non-negative DER INTEGER (tag 0x02), as the VCEK TCB extensions encode them. */
function derSmallInt(v: Uint8Array): number | undefined {
  if (v[0] !== 0x02 || v[1] === undefined || v[1] > 4 || v.length !== 2 + v[1]) return undefined;
  return v.slice(2).reduce((n, b) => n * 256 + b, 0);
}

/** VCEK signed by the ASK and issued for this chip and TCB; throws with a short reason otherwise. */
export async function verifyVcek(der: Uint8Array, ask: X509Certificate, product: Product, report: SnpReport): Promise<X509Certificate> {
  const vcek = new X509Certificate(new Uint8Array(der));
  if (!isRsaPssSha384(vcek) || !(await vcek.verify({ publicKey: ask.publicKey, signatureOnly: true })))
    throw new Error("VCEK is not signed by the ASK");
  const hwid = vcek.getExtension(OID_HWID)?.value;
  const chip = product === "Turin" ? report.chipId.slice(0, 8) : report.chipId;
  if (!hwid || !equal(new Uint8Array(hwid), chip)) throw new Error("VCEK is for another chip");
  const tcb = tcbOf(report.reportedTcbRaw, product);
  for (const f of Object.keys(OID_TCB) as (keyof Tcb)[]) {
    if (tcb[f] === undefined) continue;
    const ext = vcek.getExtension(OID_TCB[f])?.value;
    if (!ext || derSmallInt(new Uint8Array(ext)) !== tcb[f]) throw new Error(`VCEK ${f} level differs from the report`);
  }
  return vcek;
}

/** 72-byte little-endian component to 48-byte big-endian; undefined when it does not fit P-384. */
function p384Component(le: Uint8Array): Uint8Array | undefined {
  if (le.slice(P384_LEN).some((b) => b !== 0)) return undefined;
  return le.slice(0, P384_LEN).reverse();
}

/** ECDSA P-384 SHA-384 over bytes 0x000..0x2A0 with the VCEK key; r and s are 72-byte LE at 0x2A0 and 0x2E8. */
export async function verifyReportSignature(report: SnpReport, vcek: X509Certificate): Promise<boolean> {
  const r = p384Component(report.bytes.slice(SIGNED_END, SIGNED_END + SIG_COMPONENT_LEN));
  const s = p384Component(report.bytes.slice(SIGNED_END + SIG_COMPONENT_LEN, SIGNED_END + 2 * SIG_COMPONENT_LEN));
  if (!r || !s) return false;
  const key = await crypto.subtle.importKey("spki", vcek.publicKey.rawData, { name: "ECDSA", namedCurve: "P-384" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-384" }, key, new Uint8Array([...r, ...s]), report.bytes.slice(0, SIGNED_END));
}

export const CHECK_LABELS: Record<CheckId, string> = {
  shape: "Report shape",
  binding: "Address binding",
  measurement: "Published measurement",
  firmware: "Firmware floor",
  chain: "AMD certificate chain",
  vcek: "Chip key (VCEK)",
  signature: "Report signature",
};

export type AttestationInput = {
  reportHex: string;
  evmAddress: string;
  /** The hash-checked V-PROGRAM message's launch measurements and sender, or why they could not be read. */
  vprogram: { itemHash: string; sender: string; measurements: string[] } | { error: string };
  /** ALEPH_CREDITS_OWNER from /api/tee (part of the measured image); when set, the message must be published by it. */
  owner?: string;
  /** When set, the message must also be published by this address. Both comparisons are case-insensitive. */
  pinnedSender?: string;
  /** When set, the message must be this V-PROGRAM. */
  pinnedItemHash?: string;
  /** Production builds: a missing pinnedSender or pinnedItemHash fails the check instead of passing unpinned. */
  requirePins?: boolean;
  /** Measurement the proxy verified over RA-TLS; when set, the report must carry the same one. */
  proxyMeasurement?: string;
  tcbFloor?: Partial<Tcb>;
};

const abbrev = (s: string, head: number, tail: number) => (s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`);

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);

/** The seven checks, in display order. Fetches at most one cert_chain and one VCEK per candidate product. */
export async function verifyAttestation(input: AttestationInput, fetchers: Fetchers): Promise<Check[]> {
  const out = new Map<CheckId, { ok: boolean; reason: string }>();
  const set = (id: CheckId, ok: boolean, reason: string) => out.set(id, { ok, reason });
  const done = () => (Object.keys(CHECK_LABELS) as CheckId[]).map((id) => ({ id, label: CHECK_LABELS[id], ...(out.get(id) ?? { ok: false, reason: "not checked" }) }));

  let report: SnpReport;
  try {
    report = parseReport(hexToBytes(input.reportHex));
  } catch (e) {
    for (const id of Object.keys(CHECK_LABELS) as CheckId[]) set(id, false, "report unreadable");
    set("shape", false, msg(e));
    return done();
  }

  const shapeProblems = [
    report.version < 2 && `version ${report.version} < 2`,
    report.vmpl !== 0 && `VMPL ${report.vmpl}, expected 0`,
    report.debug && "debug policy bit is set",
  ].filter((p): p is string => typeof p === "string");
  set("shape", shapeProblems.length === 0, shapeProblems.join("; ") || `${REPORT_LEN} bytes, v${report.version}, VMPL 0, debug off`);

  if (!EVM_ADDRESS.test(input.evmAddress)) set("binding", false, "address is malformed");
  else {
    const bound = equal(report.reportData, await expectedReportData(input.evmAddress));
    set("binding", bound, bound ? `report_data commits to ${input.evmAddress}` : `report_data does not commit to ${input.evmAddress}`);
  }

  const vp = input.vprogram;
  const unpinned = [input.pinnedSender === undefined && "deployer", input.pinnedItemHash === undefined && "V-PROGRAM item hash"].filter(
    (p): p is string => typeof p === "string",
  );
  if (input.requirePins && unpinned.length > 0) set("measurement", false, `not pinned: this build sets no ${unpinned.join(" and no ")}`);
  else if (input.proxyMeasurement !== undefined && input.proxyMeasurement.toLowerCase() !== report.measurementHex)
    set("measurement", false, `report measurement differs from the proxy's RA-TLS measurement ${abbrev(input.proxyMeasurement, 8, 6)}`);
  else if ("error" in vp) set("measurement", false, vp.error);
  else {
    const where = `V-PROGRAM ${abbrev(vp.itemHash, 6, 6)}, published by ${abbrev(vp.sender, 6, 4)}`;
    const found = vp.measurements.some((m) => m.toLowerCase() === report.measurementHex);
    const sender = vp.sender.toLowerCase();
    const pins = [
      input.owner !== undefined && "enclave's credit owner",
      input.pinnedSender !== undefined && "pinned deployer",
      input.pinnedItemHash !== undefined && "pinned V-PROGRAM",
    ].filter((p): p is string => typeof p === "string");
    if (input.pinnedItemHash !== undefined && vp.itemHash !== input.pinnedItemHash.toLowerCase())
      set("measurement", false, `V-PROGRAM ${abbrev(vp.itemHash, 6, 6)} is not the pinned V-PROGRAM ${abbrev(input.pinnedItemHash, 6, 6)}`);
    else if (!found) set("measurement", false, `not among the measurements of ${where}`);
    else if (input.owner !== undefined && !EVM_ADDRESS.test(input.owner)) set("measurement", false, "the enclave's credit owner is malformed");
    else if (input.owner !== undefined && sender !== input.owner.toLowerCase())
      set("measurement", false, `${where}, not by the enclave's credit owner ${abbrev(input.owner, 6, 4)}`);
    else if (input.pinnedSender !== undefined && sender !== input.pinnedSender.toLowerCase())
      set("measurement", false, `${where}, not by the pinned deployer ${abbrev(input.pinnedSender, 6, 4)}`);
    else if (pins.length === 0) set("measurement", true, `matches ${where}; publisher not pinned`);
    else set("measurement", true, `matches ${where} (${pins.join(", ")})`);
  }

  const floor = effectiveFloor(input.tcbFloor);
  const short = tcbShortfalls(report.reportedTcb, floor);
  const t = report.reportedTcb;
  set("firmware", short.length === 0, short.length ? short.join(", ") : `bootloader ${t.bootloader}, tee ${t.tee}, snp ${t.snp}, microcode ${t.microcode}`);

  const products = productsOf(report);
  if (products.length === 0) {
    const why = `unknown CPU family ${report.cpuid?.family.toString(16)}`;
    for (const id of ["chain", "vcek", "signature"] as const) set(id, false, why);
    return done();
  }
  const errors: string[] = [];
  for (const product of products) {
    let ask: X509Certificate;
    try {
      ask = await verifyChain(await fetchers.certChain(product), product);
    } catch (e) {
      errors.push(`${product}: ${msg(e)}`);
      continue;
    }
    let vcek: X509Certificate;
    try {
      vcek = await verifyVcek(await fetchers.vcek(vcekUrl(product, report)), ask, product, report);
    } catch (e) {
      if (products.length > 1) {
        errors.push(`${product}: ${msg(e)}`);
        continue;
      }
      set("chain", true, `ARK-${product} pinned, ASK signed by it`);
      set("vcek", false, msg(e));
      set("signature", false, "no verified VCEK");
      return done();
    }
    set("chain", true, `ARK-${product} pinned, ASK signed by it`);
    set("vcek", true, "signed by the ASK, issued for this chip and TCB");
    const signed = await verifyReportSignature(report, vcek).catch(() => false);
    set("signature", signed, signed ? "signed by the VCEK" : "signature does not match the report");
    return done();
  }
  set("chain", false, errors.join("; "));
  set("vcek", false, "no verified AMD chain");
  set("signature", false, "no verified VCEK");
  return done();
}
