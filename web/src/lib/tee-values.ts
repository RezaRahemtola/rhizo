// API values end up in shell commands and explorer links: each is used only when it matches its exact format.
export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
export const COMMIT = /^[0-9a-f]{40}$/;
export const REPORT_DATA = /^[0-9a-f]{128}$/;
/** Hedera entity id (topic or account), shard.realm.num. */
export const ENTITY_ID = /^\d+\.\d+\.\d+$/;
export const ok = (re: RegExp, v: unknown): v is string => typeof v === "string" && re.test(v);
