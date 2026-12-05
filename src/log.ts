/** Level-tagged logging for Dokploy's log viewer, which reads a logfmt `level=<name>` prefix. */
export type Level = "info" | "warn" | "error";

const write = {
  info: (line: string) => console.log(line),
  warn: (line: string) => console.warn(line),
  error: (line: string) => console.error(line),
};

const emit = (level: Level, msg: string) => write[level](`level=${level} ${msg}`);

export const log = {
  info: (msg: string) => emit("info", msg),
  /** Dokploy has no success level name; processed things log as info. */
  success: (msg: string) => emit("info", msg),
  warn: (msg: string) => emit("warn", msg),
  error: (msg: string) => emit("error", msg),
};

const LEVELED = /^level=[a-z]+\b/i;
const DROPPED = "[x402] extension responses:";
const INSTALLED = Symbol.for("rhizo.consoleLevels");

/**
 * Tags every console line that lacks a `level=` prefix with the level of its console method, and drops the
 * @x402/core `[x402] extension responses:` line (the facilitator's Bazaar status, logged on every verify and settle).
 * Idempotent.
 */
export function installConsoleLevels(target: Console = console): void {
  const tagged = target as Console & { [INSTALLED]?: true };
  if (tagged[INSTALLED]) return;
  tagged[INSTALLED] = true;
  const wrap = (method: "log" | "info" | "warn" | "error", level: Level) => {
    const original = target[method].bind(target) as (...args: unknown[]) => void;
    target[method] = (...args: unknown[]) => {
      const [first, ...rest] = args;
      if (typeof first === "string") {
        if (first.startsWith(DROPPED)) return;
        original(LEVELED.test(first) ? first : `level=${level} ${first}`, ...rest);
      } else {
        original(`level=${level}`, ...args);
      }
    };
  };
  wrap("log", "info");
  wrap("info", "info");
  wrap("warn", "warn");
  wrap("error", "error");
}
