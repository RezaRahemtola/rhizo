import type { TcbFloor } from "@libertai/confidential-inference";

/**
 * Network floor the Aleph CLI applies to the pinned Genoa node (family 25, model 17).
 * The package checks TCB only when given a floor, so one must always be passed.
 */
export const DEFAULT_TCB_FLOOR: TcbFloor = { bootloader: 9, tee: 0, snp: 21, microcode: 84 };

const REQUIRED = ["bootloader", "tee", "snp", "microcode"] as const;
const KEYS = new Set<string>([...REQUIRED, "fmc"]);

/** Parses `bootloader=N,tee=N,snp=N,microcode=N[,fmc=N]`; each N is an SVN byte (0-255). */
export function parseTcbFloor(s: string): TcbFloor {
  const bad = (why: string) => new Error(`TEE_TCB_FLOOR ${JSON.stringify(s)}: ${why}`);
  const out: Record<string, number> = {};
  for (const part of s.split(",")) {
    const m = /^\s*([a-z]+)=(\d{1,3})\s*$/.exec(part);
    if (!m) throw bad(`expected key=N, got ${JSON.stringify(part)}`);
    const [, key, num] = m as unknown as [string, string, string];
    if (!KEYS.has(key)) throw bad(`unknown component ${key}`);
    if (key in out) throw bad(`duplicate component ${key}`);
    const n = Number(num);
    if (n > 255) throw bad(`${key} must be 0-255`);
    out[key] = n;
  }
  for (const k of REQUIRED) if (!(k in out)) throw bad(`missing ${k}`);
  const floor: TcbFloor = { bootloader: out.bootloader!, tee: out.tee!, snp: out.snp!, microcode: out.microcode! };
  if (out.fmc !== undefined) floor.fmc = out.fmc;
  return floor;
}

export function tcbFloorFromEnv(value: string | undefined): TcbFloor {
  return value?.trim() ? parseTcbFloor(value) : { ...DEFAULT_TCB_FLOOR };
}
