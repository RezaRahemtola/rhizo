import { useQuery } from "@tanstack/react-query";
import { CloudOffIcon, ShieldCheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ChainIcon } from "@/components/chain-icon";
import { CopyButton } from "@/components/copy-button";
import { EmptyState } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { LiveDot } from "@/components/live-dot";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { MIRROR_OVERRIDE, type TeeAttestation, type TeeStatus } from "@/lib/api";
import { isAliasOf } from "@/lib/hedera-alias";
import { dateTime, hashscan, relTime, shortId } from "@/lib/format";
import { useTreasuryFor } from "@/lib/queries";
import { ENTITY_ID, EVM_ADDRESS, HEX64, ok } from "@/lib/tee-values";
import { cn } from "@/lib/utils";

export type TeePhase = "loading" | "offline" | "unverified" | TeeStatus["status"];

type Q<T> = { data?: T; isError: boolean; dataUpdatedAt: number };

/** About two refetch intervals: how long a failing query's last answer still counts. */
const STALE_MS = 45_000;
const down = (q: Q<unknown>, now: number) => q.isError && (q.data === undefined || now - q.dataUpdatedAt > STALE_MS);

export function teePhase(att: Q<TeeAttestation>, tee: Q<TeeStatus>, now: number): TeePhase {
  if (down(att, now)) return "offline";
  if (!att.data) return "loading";
  if (!att.data.verified) return "unverified";
  if (down(tee, now)) return "offline";
  return tee.data?.status ?? "loading";
}

export const alephMessage = (itemHash: string) => `https://api2.aleph.im/api/v0/messages/${itemHash}`;
export const hashscanMessage = (topic: string, seq: number) => `https://hashscan.io/mainnet/topic/${topic}/message/${seq}`;
const basescanAddress = (addr: string) => `https://basescan.org/address/${addr}`;
const days = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const MAINNET_MIRROR = MIRROR_OVERRIDE ?? "https://mainnet.mirrornode.hedera.com";

/** The enclave names its Hedera account; it is shown only once the mirror node confirms it is the alias of the attested EVM address. */
function useAliasCheck(account: string | undefined, evm: string | undefined) {
  return useQuery({
    queryKey: [MAINNET_MIRROR, "alias", account, evm],
    queryFn: () => isAliasOf(MAINNET_MIRROR, account!, evm!),
    enabled: !!account && !!evm,
    staleTime: Infinity,
  });
}

const PILL: Record<Exclude<TeePhase, "loading" | "offline">, { label: string; cls: string }> = {
  running: { label: "Running", cls: "border-positive/30 bg-positive/10 text-positive" },
  starting: { label: "Starting", cls: "border-border bg-muted text-muted-foreground" },
  awaiting_funding: { label: "Awaiting funding", cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400" },
  failed: { label: "Failed", cls: "border-negative/30 bg-negative/10 text-negative" },
  unverified: { label: "Attestation not verified", cls: "border-negative/30 bg-negative/10 text-negative" },
};

function Pill({ phase }: { phase: keyof typeof PILL }) {
  const p = PILL[phase];
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap", p.cls)}>
      {phase === "running" && <LiveDot />}
      {p.label}
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center justify-end gap-0.5 text-right font-mono tabular">{children}</dd>
    </div>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm break-words text-destructive">{children}</p>;
}

export function TeeOfflineCard() {
  return (
    <Card className="gap-0 p-5">
      <EmptyState icon={CloudOffIcon} title="Beta enclave offline">
        The attested beta backend is not answering right now. The main agent keeps running on the Agent page.
      </EmptyState>
    </Card>
  );
}

export function TeeCard({ phase, att, tee }: { phase: Exclude<TeePhase, "offline">; att?: TeeAttestation; tee?: TeeStatus }) {
  const running = phase === "running";
  const treasury = useTreasuryFor("mainnet", running);
  const runway = treasury.data?.state?.compute?.runwayDays;
  const measurement = att?.verified ? att.measurement : undefined;
  const evm = tee?.identity.evmAddress;
  const alias = useAliasCheck(tee?.account, evm);

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheckIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          {running ? "Running in AMD SEV-SNP enclave" : "AMD SEV-SNP enclave"}
        </CardTitle>
        <CardDescription>Rhizo's beta runs inside a hardware-isolated AMD SEV-SNP VM; its key was created inside and never left it.</CardDescription>
        <CardAction>{phase === "loading" ? <Skeleton className="h-6 w-24 rounded-full" /> : <Pill phase={phase} />}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {phase === "unverified" && <Problem>The proxy could not verify the enclave{att?.error ? `: ${att.error}` : "."}</Problem>}
        {phase === "failed" && <Problem>The enclave failed to start{tee?.error ? `: ${tee.error}` : "."}</Problem>}
        {phase === "awaiting_funding" && evm && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
            <p className="text-sm">Send HBAR to this address on Hedera mainnet to create the agent's account.</p>
            <div className="mt-1.5 flex min-w-0 items-center gap-1">
              <code className="min-w-0 font-mono text-sm break-all">{evm}</code>
              <CopyButton value={evm} label="Copy address" />
            </div>
          </div>
        )}
        {phase === "loading" ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <dl className="grid grid-cols-1 gap-x-10 gap-y-2 md:grid-cols-2">
            {measurement && (
              <Row label="Measurement">
                <span title={measurement}>{shortId(measurement, 10, 8)}</span>
                <CopyButton value={measurement} label="Copy measurement" />
              </Row>
            )}
            {att?.itemHash && (
              <Row label="V-PROGRAM">
                {ok(HEX64, att.itemHash) ? (
                  <ExternalLink href={alephMessage(att.itemHash)} title={att.itemHash}>
                    {shortId(att.itemHash, 8, 6)}
                  </ExternalLink>
                ) : (
                  <span title={att.itemHash}>{shortId(att.itemHash, 8, 6)}</span>
                )}
              </Row>
            )}
            {att?.verified && att.verifiedAt && (
              <Row label="Verified">
                <span title={dateTime(att.verifiedAt)}>{relTime(att.verifiedAt)}</span>
              </Row>
            )}
            {tee?.identity.bootedAt && (
              <Row label="Booted">
                <span title={dateTime(tee.identity.bootedAt)}>{relTime(tee.identity.bootedAt)}</span>
              </Row>
            )}
            {tee?.account && (
              <Row label="Hedera account">
                <ChainIcon chain="hedera" className="mr-1" />
                {alias.data === true ? (
                  <ExternalLink href={hashscan.account("mainnet", tee.account)}>{tee.account}</ExternalLink>
                ) : alias.isPending ? (
                  <Skeleton className="h-4 w-20" />
                ) : (
                  <span className="text-negative" title={tee.account}>
                    {alias.isError ? "alias not checked" : "not the enclave's alias"}
                  </span>
                )}
              </Row>
            )}
            {evm && phase !== "awaiting_funding" && (
              <Row label="Base address">
                <ChainIcon chain="base" className="mr-1" />
                {ok(EVM_ADDRESS, evm) ? (
                  <ExternalLink href={basescanAddress(evm)} title={evm}>
                    {shortId(evm)}
                  </ExternalLink>
                ) : (
                  <span title={evm}>{shortId(evm)}</span>
                )}
              </Row>
            )}
            {tee?.genesis && (
              <Row label="Genesis message">
                {ok(ENTITY_ID, tee.genesis.topic) && Number.isSafeInteger(tee.genesis.seq) ? (
                  <ExternalLink href={hashscanMessage(tee.genesis.topic, tee.genesis.seq)}>
                    {tee.genesis.topic} #{tee.genesis.seq}
                  </ExternalLink>
                ) : (
                  <span>
                    {String(tee.genesis.topic)} #{String(tee.genesis.seq)}
                  </span>
                )}
              </Row>
            )}
            {running && (
              <Row label="Compute runway">
                {treasury.isPending ? <Skeleton className="h-4 w-16" /> : runway != null ? `${days.format(runway)} days` : "—"}
              </Row>
            )}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
