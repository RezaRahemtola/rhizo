import { describe, expect, it, vi } from "vitest";
import { installConsoleLevels, log } from "../src/log.js";

describe("log", () => {
  it("prefixes each level and routes warn/error to stderr methods", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    log.info("a");
    log.success("b");
    log.warn("c");
    log.error("d");
    expect(out.mock.calls).toEqual([["level=info a"], ["level=info b"]]);
    expect(warn.mock.calls).toEqual([["level=warn c"]]);
    expect(err.mock.calls).toEqual([["level=error d"]]);
    vi.restoreAllMocks();
  });

  it("keeps a multi-line message in one call", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    log.info("one\ntwo");
    expect(out).toHaveBeenCalledTimes(1);
    expect(out).toHaveBeenCalledWith("level=info one\ntwo");
    vi.restoreAllMocks();
  });

  it("rate limited upstream lines are warnings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    log.warn("[upstream] m request=r payer=p rate limited, retry after 5s");
    expect(warn.mock.calls[0]![0]).toMatch(/^level=warn \[upstream\].*rate limited/);
    vi.restoreAllMocks();
  });
});

describe("installConsoleLevels", () => {
  const make = () => {
    const calls: Record<string, unknown[][]> = { log: [], info: [], warn: [], error: [] };
    const fake = {
      log: (...a: unknown[]) => calls.log!.push(a),
      info: (...a: unknown[]) => calls.info!.push(a),
      warn: (...a: unknown[]) => calls.warn!.push(a),
      error: (...a: unknown[]) => calls.error!.push(a),
    } as unknown as Console;
    installConsoleLevels(fake);
    return { fake, calls };
  };

  it("adds a level by method and keeps existing prefixes", () => {
    const { fake, calls } = make();
    fake.log("x");
    fake.info("x");
    fake.warn("x");
    fake.error("x");
    fake.error("level=warn already");
    expect(calls.log).toEqual([["level=info x"]]);
    expect(calls.info).toEqual([["level=info x"]]);
    expect(calls.warn).toEqual([["level=warn x"]]);
    expect(calls.error).toEqual([["level=error x"], ["level=warn already"]]);
  });

  it("drops only [x402] extension responses lines", () => {
    const { fake, calls } = make();
    fake.log('[x402] extension responses: {"bazaar":{"status":"processing"}}');
    fake.log("[x402] networks available: mainnet");
    fake.log("extension responses: other");
    expect(calls.log).toEqual([["level=info [x402] networks available: mainnet"], ["level=info extension responses: other"]]);
  });

  it("is idempotent and tags non-string first arguments", () => {
    const { fake, calls } = make();
    installConsoleLevels(fake);
    fake.log({ a: 1 });
    expect(calls.log).toEqual([["level=info", { a: 1 }]]);
  });
});
