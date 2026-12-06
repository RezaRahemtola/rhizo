import type { EventEmitter } from "node:events";
import { log } from "./log.js";

/**
 * Outside the enclave SIGTERM/SIGINT stop the services and exit. In the enclave node is PID 1: exiting powers the
 * VM off and loses the key and every fund on its address, so signals are only logged, and the handler stays
 * installed so a repeated signal never reaches Node's default (exit).
 */
export function handleShutdownSignals(o: {
  tee: boolean;
  stop: () => void;
  exit?: (code: number) => void;
  proc?: EventEmitter;
}): void {
  const proc = o.proc ?? process;
  const exit = o.exit ?? ((code: number) => process.exit(code));
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    if (o.tee) {
      proc.on(sig, () => log.warn(`[tee] ${sig} ignored: exiting would power off the enclave and lose its key`));
    } else {
      proc.once(sig, () => {
        o.stop();
        exit(0);
      });
    }
  }
}
