import { useEffect, useState } from "react";
import { ErrorNote } from "@/components/empty-state";
import { TeeCard, TeeOfflineCard, teePhase } from "@/components/tee-card";
import { TeeVerify } from "@/components/tee-verify";
import { betaApi } from "@/lib/api";
import { NetworkProvider, useNetwork } from "@/lib/network";
import { ApiProvider, useTeeAttestation, useTeeStatus } from "@/lib/queries";
import { AgentBooks } from "@/pages/agent";

function BetaBooks() {
  const { infoError } = useNetwork();
  return (
    <>
      <ErrorNote error={infoError} />
      <AgentBooks />
    </>
  );
}

/** Re-renders every `ms` so time-based state (a stale answer going offline) updates without a fetch. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function BetaContent() {
  const att = useTeeAttestation();
  const tee = useTeeStatus(!!att.data?.verified);
  const now = useNow(5_000);
  const phase = teePhase(att, tee, now);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6 md:py-10">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">Beta enclave</h1>
        <p className="mt-1 text-muted-foreground">A second Rhizo agent on Hedera mainnet, with books you can trace to attested hardware.</p>
      </div>
      {phase === "offline" ? <TeeOfflineCard /> : <TeeCard phase={phase} att={att.data} tee={tee.data} />}
      {phase !== "offline" && att.data && (
        <TeeVerify att={att.data} tee={tee.data} current={phase !== "unverified" && phase !== "loading" && !!att.data.verified} />
      )}
      {/* Every other beta endpoint answers 503 until the enclave runs. */}
      {phase === "running" && (
        <NetworkProvider fixedEnv="mainnet">
          <BetaBooks />
        </NetworkProvider>
      )}
    </div>
  );
}

export function BetaPage() {
  return (
    <ApiProvider value={betaApi}>
      <BetaContent />
    </ApiProvider>
  );
}
