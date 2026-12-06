import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const KEY = `0x${"ab".repeat(32)}`;

describe("loadConfig", () => {
  it("throws when AGENT_PRIVATE_KEY is missing", () => {
    expect(() => loadConfig({})).toThrow(/AGENT_PRIVATE_KEY/);
  });

  it("rejects a malformed key", () => {
    expect(() => loadConfig({ AGENT_PRIVATE_KEY: "abc" })).toThrow(/AGENT_PRIVATE_KEY/);
    expect(() => loadConfig({ AGENT_PRIVATE_KEY: "ab".repeat(32) })).toThrow(/AGENT_PRIVATE_KEY/);
  });

  it("parses ENABLED_NETWORKS", () => {
    const cfg = loadConfig({ AGENT_PRIVATE_KEY: KEY, ENABLED_NETWORKS: "testnet,mainnet" });
    expect(cfg.enabledNetworks).toEqual(["testnet", "mainnet"]);
  });

  it("parses AGENT_NETWORKS, default mainnet", () => {
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY }).agent).toMatchObject({ enabled: false, networks: ["mainnet"], dryRun: true });
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY, AGENT_NETWORKS: "" }).agent.networks).toEqual(["mainnet"]);
    const cfg = loadConfig({ AGENT_PRIVATE_KEY: KEY, AGENT_ENABLED: "true", AGENT_NETWORKS: "testnet" });
    expect(cfg.agent).toMatchObject({ enabled: true, networks: ["testnet"], dryRun: true });
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY, AGENT_NETWORKS: " testnet , mainnet,testnet" }).agent.networks).toEqual(["testnet", "mainnet"]);
    expect(() => loadConfig({ AGENT_PRIVATE_KEY: KEY, AGENT_NETWORKS: "devnet" })).toThrow(/AGENT_NETWORKS/);
  });

  it("rejects unknown networks", () => {
    expect(() => loadConfig({ AGENT_PRIVATE_KEY: KEY, ENABLED_NETWORKS: "devnet" })).toThrow();
  });

  it("applies defaults", () => {
    const cfg = loadConfig({ AGENT_PRIVATE_KEY: KEY });
    expect(cfg.port).toBe(3000);
    expect(cfg.dbPath).toBe("data/rhizo.db");
    expect(cfg.enabledNetworks).toEqual(["testnet"]);
    expect(cfg.libertaiApiBase).toBe("https://api.libertai.io");
    expect(cfg.blockrunApiBase).toBe("https://blockrun.ai/api");
    expect(cfg.saucerswapApiKey).toBeUndefined();
    expect(cfg.hedera).toEqual({});
    expect(cfg.hcs).toEqual({});
  });

  it("includes per-network entries only when env vars are set", () => {
    const cfg = loadConfig({
      AGENT_PRIVATE_KEY: KEY,
      HEDERA_TESTNET_ACCOUNT: "0.0.1234",
      HCS_TESTNET_LEDGER_TOPIC: "0.0.1",
      HCS_TESTNET_DECISIONS_TOPIC: "0.0.2",
      HCS_MAINNET_LEDGER_TOPIC: "0.0.3",
      SAUCERSWAP_API_KEY: "k",
      PORT: "8080",
    });
    expect(cfg.hedera).toEqual({ testnet: { account: "0.0.1234" } });
    expect(cfg.hcs).toEqual({ testnet: { ledgerTopic: "0.0.1", decisionsTopic: "0.0.2" } });
    expect(cfg.port).toBe(8080);
    expect(cfg.saucerswapApiKey).toBe("k");
  });

  it("treats empty strings as unset", () => {
    const cfg = loadConfig({ AGENT_PRIVATE_KEY: KEY, PORT: "", DB_PATH: "", HEDERA_TESTNET_ACCOUNT: "" });
    expect(cfg.port).toBe(3000);
    expect(cfg.dbPath).toBe("data/rhizo.db");
    expect(cfg.hedera).toEqual({});
  });

  it("parses OWNER_ADDRESSES as a trimmed list, default empty", () => {
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY }).ownerAddresses).toEqual([]);
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY, OWNER_ADDRESSES: " 0.0.1 ,0xAbC,, " }).ownerAddresses).toEqual(["0.0.1", "0xAbC"]);
  });
});

describe("TRUST_PROXY_HOPS", () => {
  const base = { AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}` };
  it("defaults to 0 and parses a hop count", () => {
    expect(loadConfig(base).trustProxyHops).toBe(0);
    expect(loadConfig({ ...base, TRUST_PROXY_HOPS: "1" }).trustProxyHops).toBe(1);
    expect(() => loadConfig({ ...base, TRUST_PROXY_HOPS: "-1" })).toThrow();
  });
});

describe("TEE_MODE", () => {
  const OWNER = `0x${"cd".repeat(20)}`;
  const tee = { AGENT_PRIVATE_KEY: KEY, TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: OWNER };

  it("is off by default", () => {
    expect(loadConfig({ AGENT_PRIVATE_KEY: KEY }).tee).toBeUndefined();
  });

  it("requires ALEPH_CREDITS_OWNER", () => {
    expect(() => loadConfig({ ...tee, ALEPH_CREDITS_OWNER: "" })).toThrow(/ALEPH_CREDITS_OWNER/);
    expect(() => loadConfig({ ...tee, ALEPH_CREDITS_OWNER: "0x1234" })).toThrow(/ALEPH_CREDITS_OWNER/);
  });

  it("requires ENABLED_NETWORKS=mainnet", () => {
    expect(() => loadConfig({ ...tee, ENABLED_NETWORKS: "testnet,mainnet" })).toThrow(/ENABLED_NETWORKS/);
    expect(() => loadConfig({ ...tee, ENABLED_NETWORKS: "testnet" })).toThrow(/ENABLED_NETWORKS/);
  });

  it("parses the tee section with defaults", () => {
    expect(loadConfig(tee).tee).toEqual({
      alephOwner: OWNER,
      alephApiBase: "https://api2.aleph.im",
      creditsUrl: "https://api.libertai.io/libertai/aleph-credits",
    });
  });

  it("reads the enclave wallet creation time", () => {
    expect(loadConfig({ ...tee, TEE_WALLET_CREATED_AT: "1800000000000" }).tee?.walletCreatedAtMs).toBe(1_800_000_000_000);
    expect(loadConfig(tee).tee?.walletCreatedAtMs).toBeUndefined();
    expect(() => loadConfig({ ...tee, TEE_WALLET_CREATED_AT: "yesterday" })).toThrow(/TEE_WALLET_CREATED_AT/);
  });
});
