import type { TeeIdentity } from "./identity.js";

/** Public boot state served at /api/tee. Must only ever hold public data. */
export type TeeStatus = {
  status: "awaiting_funding" | "starting" | "running" | "failed";
  /** Redacted reason when status is "failed". */
  error?: string;
  identity: TeeIdentity;
  account?: string;
  topics?: { ledger: string; decisions: string };
  measurement?: string;
  reportHex?: string;
  reportDataHex: string;
  genesis?: { topic: string; seq: number };
  /** ALEPH_CREDITS_OWNER from the measured image's env: the account that must publish the V-PROGRAM. */
  alephOwner?: string;
};

let current: TeeStatus | undefined;

export function getTeeStatus(): TeeStatus | undefined {
  return current;
}

export function setTeeStatus(next: TeeStatus): void {
  current = next;
}

export function updateTeeStatus(patch: Partial<TeeStatus>): void {
  if (!current) throw new Error("tee status not initialized");
  current = { ...current, ...patch };
}

export function clearTeeStatus(): void {
  current = undefined;
}
