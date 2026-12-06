import { CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { VProgram } from "@/lib/aleph-message";
import type { TeeAttestation, TeeStatus } from "@/lib/api";
import type { Check, Fetchers } from "@/lib/snp";
import { cn } from "@/lib/utils";

// Guard against the proxy pointing at another publisher's or another V-PROGRAM. Production builds without them fail as "not pinned".
const PINNED_DEPLOYER = import.meta.env.VITE_BETA_DEPLOYER?.trim() || undefined;
const PINNED_ITEM_HASH = import.meta.env.VITE_BETA_VPROGRAM_HASH?.trim().toLowerCase() || undefined;

// AMD rate-limits KDS: every URL is fetched at most once per page session. Failed fetches are forgotten so a retry can succeed.
const cache = new Map<string, Promise<unknown>>();
function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

/** The hash-checked V-PROGRAM message, fetched once per page session (api2.aleph.im answers any origin). */
export function loadVProgram(itemHash: string): Promise<VProgram> {
  return once(`aleph:${itemHash}`, () => import("@/lib/aleph-message").then((m) => m.vprogramMeasurements(itemHash)));
}

async function get(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${new URL(url, location.href).host} answered ${res.status}`);
  return res;
}

async function runChecks(att: TeeAttestation, tee: TeeStatus): Promise<Check[]> {
  const snp = await import("@/lib/snp");
  const fetchers: Fetchers = {
    certChain: (product) => {
      const url = snp.certChainUrl(product);
      return once(url, () => get(url).then((r) => r.text()));
    },
    vcek: (url) => once(url, () => get(url).then(async (r) => new Uint8Array(await r.arrayBuffer()))),
  };
  const vprogram = await loadVProgram(att.itemHash).catch(
    (e: unknown) => ({ error: `V-PROGRAM message: ${e instanceof Error ? e.message : String(e)}` }),
  );
  return snp.verifyAttestation(
    {
      reportHex: tee.reportHex ?? "",
      evmAddress: tee.identity.evmAddress,
      vprogram,
      owner: tee.alephOwner,
      pinnedSender: PINNED_DEPLOYER,
      pinnedItemHash: PINNED_ITEM_HASH,
      requirePins: import.meta.env.PROD,
      proxyMeasurement: att.verified ? att.measurement : undefined,
      tcbFloor: att.tcbFloor,
    },
    fetchers,
  );
}

type State = { kind: "idle" } | { kind: "running" } | { kind: "done"; checks: Check[] } | { kind: "error"; message: string };

/**
 * `current` is false while the proxy reports the enclave unverified or its answer is stale: no result is shown then,
 * so an earlier pass never reads as the present state.
 */
export function TeeBrowserVerify({ att, tee, current }: { att: TeeAttestation; tee?: TeeStatus; current: boolean }) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const ready = !!tee?.reportHex && current;
  // A result belongs to one report: a new boot (new key, new report) clears it, and a run started for an older report
  // never sets its result.
  const run = useRef(0);
  useEffect(() => {
    run.current++;
    setState({ kind: "idle" });
  }, [tee?.reportHex]);
  const verify = () => {
    if (!tee) return;
    const id = ++run.current;
    setState({ kind: "running" });
    runChecks(att, tee).then(
      (checks) => run.current === id && setState({ kind: "done", checks }),
      (e: unknown) => run.current === id && setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }),
    );
  };
  const passed = state.kind === "done" && state.checks.every((c) => c.ok);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={verify} disabled={!ready || state.kind === "running"}>
          {state.kind === "running" && <LoaderCircleIcon aria-hidden="true" className="animate-spin" />}
          Verify in my browser
        </Button>
        {!current ? (
          <span className="text-xs">The proxy has not verified the enclave; checks resume once it does.</span>
        ) : (
          !tee?.reportHex && <span className="text-xs">The enclave has not published its report yet.</span>
        )}
      </div>
      <p>
        Your browser checks AMD's signature, the firmware level and that this exact measurement is the one published on Aleph; to tie that
        measurement to Rhizo's source code, rebuild the image (step below).
      </p>
      {current && state.kind === "error" && (
        <p role="alert" className="text-destructive">
          Could not run the checks: {state.message}
        </p>
      )}
      {current && state.kind === "done" && (
        <div aria-live="polite" className="flex flex-col gap-1.5 rounded-lg border p-3">
          <ul className="flex flex-col gap-1.5">
            {state.checks.map((c) => (
              <li key={c.id} className="flex items-start gap-2">
                {c.ok ? (
                  <CheckIcon aria-label="passed" className="mt-0.5 size-4 shrink-0 text-positive" />
                ) : (
                  <XIcon aria-label="failed" className="mt-0.5 size-4 shrink-0 text-negative" />
                )}
                <span className="min-w-0">
                  <span className="text-foreground">{c.label}</span>
                  <span className="break-words"> · {c.reason}</span>
                </span>
              </li>
            ))}
          </ul>
          <p className={cn("mt-1 border-t pt-2 font-medium", passed ? "text-positive" : "text-negative")}>
            {passed
              ? "Verified: an AMD-genuine, non-debug enclave running the measurement published in this V-PROGRAM created this address."
              : "Not verified: at least one check failed."}
          </p>
        </div>
      )}
    </div>
  );
}
