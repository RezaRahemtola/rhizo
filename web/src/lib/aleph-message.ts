import { bytesToHex } from "./hex.js";

export const ALEPH_API = "https://api2.aleph.im";
const ITEM_HASH = /^[0-9a-f]{64}$/;

type MessageResponse = { message?: { item_hash?: unknown; item_type?: unknown; item_content?: unknown; sender?: unknown } };
type VProgramContent = { address?: unknown; workload?: { ref?: unknown }; verification?: { measurements?: { registers?: { launch?: unknown } }[] } };

export type VProgram = { itemHash: string; sender: string; workloadRef?: string; measurements: string[] };

/**
 * Sender, workload ref and launch measurements of an inline V-PROGRAM message, after checking item_hash == sha256(item_content).
 * Measurements are read from item_content, never from the API's parsed `content`, so they are covered by the hash.
 * `sender` must equal item_content's hash-covered `address`; a message published by a delegate is rejected.
 * Signatures are not checked here: attributing the message to `sender` relies on the Aleph network having accepted it.
 */
export async function vprogramMeasurements(itemHash: string, apiBase = ALEPH_API, fetchFn: typeof fetch = fetch): Promise<VProgram> {
  if (!ITEM_HASH.test(itemHash)) throw new Error("item hash is malformed");
  const res = await fetchFn(`${apiBase}/api/v0/messages/${itemHash}`);
  if (!res.ok) throw new Error(`Aleph API answered ${res.status}`);
  const msg = ((await res.json()) as MessageResponse).message;
  if (msg?.item_hash !== itemHash) throw new Error("Aleph returned another message");
  if (msg.item_type !== "inline" || typeof msg.item_content !== "string") throw new Error("message is not inline; hash not checkable");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg.item_content));
  if (bytesToHex(new Uint8Array(digest)) !== itemHash) throw new Error("message content does not match its hash");
  const content = JSON.parse(msg.item_content) as VProgramContent;
  const out = (content.verification?.measurements ?? []).map((m) => m?.registers?.launch).filter((m): m is string => typeof m === "string");
  if (out.length === 0) throw new Error("message publishes no launch measurement");
  if (typeof msg.sender !== "string" || typeof content.address !== "string" || msg.sender.toLowerCase() !== content.address.toLowerCase())
    throw new Error("message sender differs from its content's address");
  const ref = content.workload?.ref;
  return { itemHash, sender: msg.sender, workloadRef: typeof ref === "string" ? ref : undefined, measurements: out };
}
