import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { handleShutdownSignals } from "../src/shutdown.js";

describe("handleShutdownSignals", () => {
  it("stops and exits on SIGTERM outside the enclave", () => {
    const proc = new EventEmitter();
    const stop = vi.fn();
    const exit = vi.fn();
    handleShutdownSignals({ tee: false, stop, exit, proc });
    proc.emit("SIGTERM");
    expect(stop).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("never stops or exits in TEE mode, on any number of signals", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const proc = new EventEmitter();
    const stop = vi.fn();
    const exit = vi.fn();
    handleShutdownSignals({ tee: true, stop, exit, proc });
    for (const sig of ["SIGTERM", "SIGINT", "SIGTERM", "SIGINT"]) proc.emit(sig);
    expect(stop).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    expect(proc.listenerCount("SIGINT")).toBe(1);
    vi.restoreAllMocks();
  });
});
