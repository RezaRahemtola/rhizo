import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ runtimeThrows: false, appThrows: false, runtimes: 0, apps: 0, paymentStops: 0 }));

vi.mock("../src/gateway/x402.js", async (orig) => {
  const m = await orig<typeof import("../src/gateway/x402.js")>();
  return {
    ...m,
    buildPaymentMiddleware: async () =>
      Object.assign((_req: unknown, _res: unknown, next: () => void) => next(), { stop: () => void hooks.paymentStops++ }),
  };
});

vi.mock("../src/agent/runtime.js", async (orig) => {
  const m = await orig<typeof import("../src/agent/runtime.js")>();
  return {
    ...m,
    createAgentRuntime: (...args: Parameters<typeof m.createAgentRuntime>) => {
      hooks.runtimes++;
      if (hooks.runtimeThrows) throw new Error("runtime wiring broke");
      return m.createAgentRuntime(...args);
    },
  };
});
vi.mock("../src/gateway/app.js", async (orig) => {
  const m = await orig<typeof import("../src/gateway/app.js")>();
  return {
    ...m,
    createApp: (...args: Parameters<typeof m.createApp>) => {
      hooks.apps++;
      if (hooks.appThrows) throw new Error("app wiring broke");
      return m.createApp(...args);
    },
  };
});

const { preflight, start } = await import("../src/main.js");

const teeEnv = {
  TEE_MODE: "true",
  ENABLED_NETWORKS: "mainnet",
  ALEPH_CREDITS_OWNER: "0x" + "ab".repeat(20),
  DB_PATH: ":memory:",
};

describe("preflight", () => {
  afterEach(() => {
    hooks.runtimeThrows = false;
    hooks.appThrows = false;
    vi.restoreAllMocks();
  });

  it("passes for the enclave's configuration without a key or account", async () => {
    await expect(preflight(teeEnv)).resolves.toBeUndefined();
  });

  it("builds the agent runtime and the app without any network call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const [runtimes, apps] = [hooks.runtimes, hooks.apps];
    await preflight(teeEnv);
    expect(hooks.runtimes).toBe(runtimes + 1);
    expect(hooks.apps).toBe(apps + 1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects when the runtime or app wiring throws", async () => {
    hooks.runtimeThrows = true;
    await expect(preflight(teeEnv)).rejects.toThrow(/runtime wiring broke/);
    hooks.runtimeThrows = false;
    hooks.appThrows = true;
    await expect(preflight(teeEnv)).rejects.toThrow(/app wiring broke/);
  });

  it("rejects a configuration the main server would reject", async () => {
    await expect(preflight({ ...teeEnv, ALEPH_CREDITS_OWNER: "" })).rejects.toThrow(/ALEPH_CREDITS_OWNER/);
    await expect(preflight({ ...teeEnv, AGENT_INTERVAL_MS: "5" })).rejects.toThrow(/AGENT_INTERVAL_MS/);
  });

  it("rejects when the database cannot be opened", async () => {
    await expect(preflight({ ...teeEnv, DB_PATH: "/dev/null/rhizo.db" })).rejects.toThrow();
  });

  it("start stops what it started when the wiring throws, so it can run again", async () => {
    hooks.runtimeThrows = true;
    const env = {
      ...teeEnv,
      AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      HEDERA_MAINNET_ACCOUNT: "0.0.1",
      HCS_MAINNET_LEDGER_TOPIC: "0.0.2",
      HCS_MAINNET_DECISIONS_TOPIC: "0.0.3",
    };
    const stops = hooks.paymentStops;
    await expect(start(env)).rejects.toThrow(/runtime wiring broke/);
    expect(hooks.paymentStops).toBe(stops + 1);
    await expect(start(env)).rejects.toThrow(/runtime wiring broke/);
    expect(hooks.paymentStops).toBe(stops + 2);
  });

  it("start rejects and stops what it started when the port is taken", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const port = (blocker.address() as { port: number }).port;
    try {
      const stops = hooks.paymentStops;
      await expect(
        start({
          ...teeEnv,
          PORT: String(port),
          AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
          HEDERA_MAINNET_ACCOUNT: "0.0.1",
          HCS_MAINNET_LEDGER_TOPIC: "0.0.2",
          HCS_MAINNET_DECISIONS_TOPIC: "0.0.3",
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(hooks.paymentStops).toBe(stops + 1);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });
});
