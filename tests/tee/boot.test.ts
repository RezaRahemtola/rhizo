import { createServer } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { boot, removeCrashGuards, topicCreateTx, type HederaOps } from "../../src/tee/boot.js";
import { getTeeStatus } from "../../src/tee/state.js";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** snpguest stand-in: writes a report carrying the requested report_data and a 0xab measurement. */
const snpExec = async (_file: string, args: string[]) => {
  const report = Buffer.alloc(1184, 0xab);
  readFileSync(args[2]!).copy(report, 0x50);
  writeFileSync(args[1]!, report);
};
const preflight = async () => {};

const ENV_KEYS = ["AGENT_PRIVATE_KEY", "HEDERA_MAINNET_ACCOUNT", "HCS_MAINNET_LEDGER_TOPIC", "HCS_MAINNET_DECISIONS_TOPIC", "TEE_MODE", "TEE_WALLET_CREATED_AT"];

describe("boot", () => {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
    removeCrashGuards();
  });

  it("boots to the server and never exposes the private key", async () => {
    const logs: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    const port = await freePort();
    let waitBody = "";
    let waitOther = 0;
    let accountPolls = 0;
    const mirror = vi.fn(async (path: string) => {
      if (path.startsWith("/api/v1/accounts/0x")) {
        if (accountPolls++ === 0) {
          const tee = await fetch(`http://127.0.0.1:${port}/api/tee`);
          waitBody = await tee.text();
          waitOther = (await fetch(`http://127.0.0.1:${port}/v1/models`)).status;
          return new Response("{}", { status: 404 });
        }
        return Response.json({ account: "0.0.900" });
      }
      if (path.startsWith("/api/v1/accounts/0.0.900/tokens")) return Response.json({ tokens: [] });
      throw new Error(`unexpected mirror path ${path}`);
    });
    const submitted: { topic: string; msg: string }[] = [];
    let opsKey = "";
    const ops: HederaOps = {
      associate: vi.fn(async () => {}),
      createTopic: vi.fn(async (memo: string) => (memo === "rhizo-tee ledger" ? "0.0.1001" : "0.0.1002")),
      submit: vi.fn(async (topic: string, msg: string) => {
        submitted.push({ topic, msg });
        return { seq: 1 };
      }),
      close: vi.fn(),
    };
    let statusAtImport = "";
    let envAtImport: Record<string, string | undefined> = {};
    const importMain = vi.fn(async () => {
      statusAtImport = getTeeStatus()!.status;
      envAtImport = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    });
    const exec = vi.fn(snpExec);

    const bootAt = Date.now();
    await boot({
      mirror,
      hedera: (_account, key) => {
        opsKey = key;
        return ops;
      },
      exec,
      preflight,
      importMain,
      sleep: async () => {},
      port,
    });

    const key = opsKey;
    expect(key).toMatch(/^0x[0-9a-f]{64}$/);
    expect(envAtImport).toEqual({
      AGENT_PRIVATE_KEY: key,
      HEDERA_MAINNET_ACCOUNT: "0.0.900",
      HCS_MAINNET_LEDGER_TOPIC: "0.0.1001",
      HCS_MAINNET_DECISIONS_TOPIC: "0.0.1002",
      TEE_MODE: "true",
      TEE_WALLET_CREATED_AT: expect.stringMatching(/^\d+$/),
    });
    const createdAt = Number(envAtImport.TEE_WALLET_CREATED_AT);
    expect(createdAt).toBeGreaterThanOrEqual(bootAt);
    expect(createdAt).toBeLessThanOrEqual(Date.now());
    expect(ops.associate).toHaveBeenCalledWith("0.0.456858");
    expect(statusAtImport).toBe("starting");

    const status = getTeeStatus()!;
    expect(status.status).toBe("running");
    expect(status.account).toBe("0.0.900");
    expect(status.topics).toEqual({ ledger: "0.0.1001", decisions: "0.0.1002" });
    expect(status.measurement).toBe("ab".repeat(48));
    expect(status.genesis).toEqual({ topic: "0.0.1002", seq: 1 });

    expect(JSON.parse(waitBody).status).toBe("awaiting_funding");
    expect(waitOther).toBe(503);
    await expect(fetch(`http://127.0.0.1:${port}/api/tee`)).rejects.toThrow();

    expect(submitted).toHaveLength(1);
    const genesis = JSON.parse(submitted[0]!.msg);
    expect(submitted[0]!.topic).toBe("0.0.1002");
    expect(genesis).toMatchObject({
      type: "tee_genesis",
      v: 1,
      evm: status.identity.evmAddress,
      account: "0.0.900",
      measurement: status.measurement,
      reportData: status.reportDataHex,
    });
    expect(Buffer.from(genesis.report, "base64").toString("hex")).toBe(status.reportHex);

    const hex = key.slice(2);
    for (const text of [...logs, waitBody, JSON.stringify(status), submitted[0]!.msg]) {
      expect(text.toLowerCase()).not.toContain(hex);
    }
  });

  it("retries a failing main server start with backoff, serving the redacted error meanwhile", async () => {
    const logs: string[] = [];
    for (const m of ["log", "warn", "error"] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const port = await freePort();
    let key = "";
    const ops: HederaOps = {
      associate: vi.fn(async () => {}),
      createTopic: vi.fn(async (memo: string) => (memo === "rhizo-tee ledger" ? "0.0.1" : "0.0.2")),
      submit: vi.fn(async () => ({ seq: 1 })),
      close: vi.fn(),
    };
    let failures = 2;
    const importMain = vi.fn(async () => {
      if (failures-- > 0) throw new Error(`config rejected ${process.env.AGENT_PRIVATE_KEY}`);
    });
    const bodies: { status: string; error?: string }[] = [];
    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
      if (importMain.mock.calls.length > 0) bodies.push(await (await fetch(`http://127.0.0.1:${port}/api/tee`)).json());
    });
    const server = await boot({
      mirror: async (path) => (path.includes("/tokens") ? Response.json({ tokens: [] }) : Response.json({ account: "0.0.5" })),
      hedera: (_account, k) => {
        key = k;
        return ops;
      },
      exec: snpExec,
      preflight,
      importMain,
      sleep,
      port,
    });
    expect(server).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    expect(importMain).toHaveBeenCalledTimes(3);
    expect(delays.slice(-2)).toEqual([5_000, 10_000]);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.status).toBe("starting");
      expect(body.error).toContain("config rejected [redacted]");
    }
    const status = getTeeStatus()!;
    expect(status.status).toBe("running");
    expect(status.error).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/api/tee`)).rejects.toThrow();
    expect(logs.filter((l) => l.includes("main server start failed"))).toHaveLength(2);
    const hex = key.slice(2);
    for (const text of [...logs, JSON.stringify(bodies)]) expect(text.toLowerCase()).not.toContain(hex);
  });

  it("reports running without error when a retried start succeeds after a stray rejection of a failed attempt", async () => {
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
    const ops: HederaOps = {
      associate: vi.fn(async () => {}),
      createTopic: vi.fn(async (memo: string) => (memo === "rhizo-tee ledger" ? "0.0.1" : "0.0.2")),
      submit: vi.fn(async () => ({ seq: 1 })),
      close: vi.fn(),
    };
    let attempt = 0;
    await boot({
      mirror: async (path) => (path.includes("/tokens") ? Response.json({ tokens: [] }) : Response.json({ account: "0.0.5" })),
      hedera: () => ops,
      exec: snpExec,
      preflight,
      importMain: async () => {
        if (attempt++ > 0) return;
        process.emit("unhandledRejection", new Error("leftover of the failed attempt"), Promise.resolve());
        throw new Error("listen EADDRINUSE");
      },
      sleep: async () => {},
      port: await freePort(),
    });
    expect(attempt).toBe(2);
    const status = getTeeStatus()!;
    expect(status.status).toBe("running");
    expect(status.error).toBeUndefined();
  });

  it("retries a failing topic creation without recreating finished steps", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const mirror = vi.fn(async (path: string) =>
      path.includes("/tokens") ? Response.json({ tokens: [{ token_id: "0.0.456858" }] }) : Response.json({ account: "0.0.5" }),
    );
    let decisionsFails = 2;
    const ops: HederaOps = {
      associate: vi.fn(async () => {}),
      createTopic: vi.fn(async (memo: string) => {
        if (memo === "rhizo-tee decisions" && decisionsFails-- > 0) throw new Error("BUSY");
        return memo === "rhizo-tee ledger" ? "0.0.1" : "0.0.2";
      }),
      submit: vi.fn(async () => ({ seq: 3 })),
      close: vi.fn(),
    };
    const sleep = vi.fn(async () => {});
    await boot({
      mirror,
      hedera: () => ops,
      exec: snpExec,
      preflight,
      importMain: async () => {},
      sleep,
      port: await freePort(),
    });
    expect(ops.associate).not.toHaveBeenCalled();
    expect(ops.createTopic).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(getTeeStatus()!.measurement).toBe("ab".repeat(48));
  });

  it("survives an unhandled rejection after boot and logs it redacted", async () => {
    const logs: string[] = [];
    for (const m of ["log", "error"] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let key = "";
    await boot({
      mirror: async (path) => (path.includes("/tokens") ? Response.json({ tokens: [] }) : Response.json({ account: "0.0.5" })),
      hedera: (_account, k) => {
        key = k;
        return { associate: async () => {}, createTopic: async () => "0.0.1", submit: async () => ({ seq: 1 }), close: () => {} };
      },
      exec: snpExec,
      preflight,
      importMain: async () => {},
      sleep: async () => {},
      port: await freePort(),
    });
    expect(getTeeStatus()!.status).toBe("running");

    expect(process.listenerCount("unhandledRejection")).toBeGreaterThan(0);
    process.emit("unhandledRejection", new Error(`late failure ${key}`), Promise.resolve());
    process.emit("uncaughtException", new Error(`thrown ${key.slice(2)}`), "uncaughtException");

    expect(exit).not.toHaveBeenCalled();
    expect(getTeeStatus()!.status).toBe("running");
    const hex = key.slice(2);
    const crash = logs.filter((l) => l.includes("unhandled rejection") || l.includes("uncaught exception"));
    expect(crash).toHaveLength(2);
    expect(crash[0]).toContain("late failure [redacted]");
    for (const l of logs) expect(l.toLowerCase()).not.toContain(hex);
  });

  it("marks the boot failed on an uncaught error before running", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let atImport: unknown;
    await boot({
      mirror: async (path) => {
        if (!path.includes("/tokens")) process.emit("uncaughtException", new Error("socket blew up"), "uncaughtException");
        return path.includes("/tokens") ? Response.json({ tokens: [] }) : Response.json({ account: "0.0.5" });
      },
      hedera: () => ({ associate: async () => {}, createTopic: async () => "0.0.1", submit: async () => ({ seq: 1 }), close: () => {} }),
      exec: snpExec,
      preflight,
      importMain: async () => {
        atImport = { ...getTeeStatus() };
      },
      sleep: async () => {},
      port: await freePort(),
    });
    expect(atImport).toMatchObject({ status: "failed", error: expect.stringContaining("socket blew up") });
    expect(getTeeStatus()!.status).toBe("failed");
    expect(exit).not.toHaveBeenCalled();
  });

  it("reports failed and never awaits funding when the preflight fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await freePort();
    const mirror = vi.fn(async () => Response.json({}));
    const importMain = vi.fn(async () => {});
    const server = await boot({
      mirror,
      hedera: () => {
        throw new Error("unreachable");
      },
      exec: snpExec,
      preflight: async () => {
        throw new Error("Invalid configuration: AGENT_INTERVAL_MS: too small");
      },
      importMain,
      sleep: async () => {},
      port,
    });
    try {
      expect(server?.listening).toBe(true);
      const body = await (await fetch(`http://127.0.0.1:${port}/api/tee`)).json();
      expect(body.status).toBe("failed");
      expect(body.error).toContain("AGENT_INTERVAL_MS");
      expect(mirror).not.toHaveBeenCalled();
      expect(importMain).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => server?.close(r));
    }
  });

  it("reports failed while the SNP report is unavailable and awaits funding only once it exists", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    let reportFails = 3;
    const exec = vi.fn(async (file: string, args: string[]) => {
      if (reportFails-- > 0) throw new Error("no sev-guest");
      return snpExec(file, args);
    });
    const sleep = vi.fn(async () => {
      const s = getTeeStatus()!;
      seen.push(`${s.status}:${s.error ?? ""}`);
    });
    let statusAtMirror: { status: string; error?: string } | undefined;
    await boot({
      mirror: async (path) => {
        statusAtMirror ??= { ...getTeeStatus()! };
        return path.includes("/tokens") ? Response.json({ tokens: [] }) : Response.json({ account: "0.0.5" });
      },
      hedera: () => ({ associate: async () => {}, createTopic: async () => "0.0.1", submit: async () => ({ seq: 1 }), close: () => {} }),
      exec,
      preflight,
      importMain: async () => {},
      sleep,
      port: await freePort(),
    });
    expect(exec).toHaveBeenCalledTimes(4);
    expect(seen).toHaveLength(3);
    for (const s of seen) expect(s).toMatch(/^failed:no attestation: .*no sev-guest/);
    expect(statusAtMirror).toMatchObject({ status: "awaiting_funding" });
    expect(statusAtMirror!.error).toBeUndefined();
    expect(getTeeStatus()!.status).toBe("running");
    expect(getTeeStatus()!.measurement).toBe("ab".repeat(48));
  });
});

describe("topicCreateTx", () => {
  it("sets the enclave key as submit key and no admin key", () => {
    const key = PrivateKey.generateECDSA().publicKey;
    const tx = topicCreateTx("rhizo ledger", key);
    expect(tx.getSubmitKey()?.toString()).toBe(key.toString());
    expect(tx.getAdminKey()).toBeNull();
    expect(tx.getTopicMemo()).toBe("rhizo ledger");
  });
});
