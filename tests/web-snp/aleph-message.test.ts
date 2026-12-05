import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { vprogramMeasurements } from "../../web/src/lib/aleph-message.js";

const owner = "0xAbC0000000000000000000000000000000000001";
const content = JSON.stringify({ address: owner, workload: { ref: "f00d" }, verification: { measurements: [{ vcpu_type: "EPYC-Genoa", registers: { launch: "aa" } }, { registers: { launch: "bb" } }] } });
const hash = createHash("sha256").update(content).digest("hex");
const serve = (message: unknown) => (async () => new Response(JSON.stringify({ message }))) as unknown as typeof fetch;

describe("vprogramMeasurements", () => {
  it("returns sender, workload ref and launch measurements of a hash-checked inline message", async () => {
    expect(
      await vprogramMeasurements(hash, "https://x", serve({ item_hash: hash, sender: owner.toLowerCase(), item_type: "inline", item_content: content })),
    ).toEqual({ itemHash: hash, sender: owner.toLowerCase(), workloadRef: "f00d", measurements: ["aa", "bb"] });
  });

  it("rejects a sender other than the content's address", async () => {
    const msg = { item_hash: hash, sender: "0x0000000000000000000000000000000000000009", item_type: "inline", item_content: content };
    await expect(vprogramMeasurements(hash, "https://x", serve(msg))).rejects.toThrow(/sender differs/);
  });

  it("rejects content that does not hash to the item hash", async () => {
    const forged = content.replace('"aa"', '"cc"');
    await expect(vprogramMeasurements(hash, "https://x", serve({ item_hash: hash, sender: owner, item_type: "inline", item_content: forged }))).rejects.toThrow(
      /does not match its hash/,
    );
  });

  it("rejects a non-inline message and a malformed hash", async () => {
    await expect(vprogramMeasurements(hash, "https://x", serve({ item_hash: hash, item_type: "storage" }))).rejects.toThrow(/not inline/);
    await expect(vprogramMeasurements("../x", "https://x", serve({}))).rejects.toThrow(/malformed/);
  });
});
