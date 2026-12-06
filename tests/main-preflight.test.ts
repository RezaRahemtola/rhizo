import { describe, expect, it } from "vitest";
import { preflight } from "../src/main.js";

const teeEnv = {
  TEE_MODE: "true",
  ENABLED_NETWORKS: "mainnet",
  ALEPH_CREDITS_OWNER: "0x" + "ab".repeat(20),
  DB_PATH: ":memory:",
};

describe("preflight", () => {
  it("passes for the enclave's configuration without a key or account", async () => {
    await expect(preflight(teeEnv)).resolves.toBeUndefined();
  });

  it("rejects a configuration the main server would reject", async () => {
    await expect(preflight({ ...teeEnv, ALEPH_CREDITS_OWNER: "" })).rejects.toThrow(/ALEPH_CREDITS_OWNER/);
    await expect(preflight({ ...teeEnv, AGENT_INTERVAL_MS: "5" })).rejects.toThrow(/AGENT_INTERVAL_MS/);
  });

  it("rejects when the database cannot be opened", async () => {
    await expect(preflight({ ...teeEnv, DB_PATH: "/dev/null/rhizo.db" })).rejects.toThrow();
  });
});
