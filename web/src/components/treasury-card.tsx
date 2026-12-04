import { CoinsIcon } from "lucide-react";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { httpsOnly } from "@/lib/api";
import { dateTime, hashscan, relTime, usd } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useTreasury } from "@/lib/queries";

const fmt = (v: number | null | undefined, digits = 4) =>
  v == null ? "n/a" : new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(v);

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-mono tabular">{children}</dd>
    </div>
  );
}

export function TreasuryCard() {
  const { env } = useNetwork();
  const q = useTreasury();
  const t = q.data;
  const s = t?.state;
  const staked = s?.staking?.stakedNodeId;
  const nodeName = (id: number) => s?.nodes.find((n) => n.nodeId === id)?.description;
  const stakingOnly = env === "testnet";
  const f = s?.stakingFacts;

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Treasury</CardTitle>
        <CardDescription>
          {stakingOnly
            ? "On testnet the agent only stakes: it watches the node reward rates and its staking status."
            : "What the agent watches to manage its own money: staking, HBAR price on SaucerSwap and Chainlink, Base runway and the bridge."}
          {t && (
            <>
              {" "}
              Agent loop: {t.agent.enabled ? (t.agent.dryRun ? "dry run" : "live") : "off"}, every {Math.round(t.agent.intervalMs / 60_000)} min,
              reasoning with <span className="font-mono">{t.agent.model}</span>
              {t.agent.escalationModel ? (
                <>
                  , escalating to <span className="font-mono">{t.agent.escalationModel}</span> when unsure or before any swap.
                </>
              ) : (
                " only."
              )}
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ErrorNote error={q.error} />
        {q.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : !s ? (
          <EmptyState icon={CoinsIcon} title="No treasury reading yet">
            The first observation appears once the API has read the mirror node and the price feeds.
          </EmptyState>
        ) : stakingOnly ? (
          <>
            <dl className="flex flex-col gap-1.5">
              <Row label="Staking">
                {staked == null ? (
                  "not staked"
                ) : (
                  <ExternalLink href={hashscan.node(env, staked)} title={nodeName(staked)}>
                    node {staked}
                  </ExternalLink>
                )}
                {f?.node && ` · ${fmt(f.node.yearlyPct, 2)}%/yr`}
              </Row>
              {staked != null && f && (
                <Row label="Status">{f.earning ? "earning" : f.eligibleFrom ? `eligible from ${dateTime(f.eligibleFrom)}` : "not earning"}</Row>
              )}
              {s.staking && s.staking.pendingRewardHbar > 0 && <Row label="Pending reward">{fmt(s.staking.pendingRewardHbar, 6)} HBAR</Row>}
              {f && <Row label="Expected reward">{fmt(f.current.yearlyHbar, 4)} HBAR/yr</Row>}
              {f?.best && (
                <Row label="Best node by reward rate">
                  node {f.best.nodeId} · {fmt(f.best.yearlyPct, 2)}%/yr
                </Row>
              )}
              <Row label="Last staking change">{s.counters.lastStakeAt ? relTime(s.counters.lastStakeAt) : "never"}</Row>
            </dl>
            <p className="text-xs text-muted-foreground">
              Read <time dateTime={s.at} title={dateTime(s.at)}>{relTime(s.at)}</time>
              {s.errors.length > 0 && ` · ${s.errors.length} source(s) unavailable`}
            </p>
          </>
        ) : (
          <>
            <dl className="flex flex-col gap-1.5">
              <Row label="Staking">
                {staked == null ? (
                  "not staked"
                ) : (
                  <ExternalLink href={hashscan.node(env, staked)} title={nodeName(staked)}>
                    node {staked}
                  </ExternalLink>
                )}
                {s.staking && s.staking.pendingRewardHbar > 0 && ` · ${fmt(s.staking.pendingRewardHbar, 6)} HBAR pending`}
              </Row>
              {s.bestNodeId != null && <Row label="Best node by reward rate">node {s.bestNodeId}</Row>}
              <Row label="HBAR/USD Chainlink">{fmt(s.prices.chainlinkHbarUsd, 6)}</Row>
              <Row label="HBAR/USD SaucerSwap">
                {fmt(s.prices.saucerHbarUsd, 6)}
                {s.prices.deviation != null && ` (${fmt(s.prices.deviation * 100, 2)}%)`}
              </Row>
              <Row label="Base runway">
                {s.baseRunwayDays == null ? "n/a" : `${fmt(s.baseRunwayDays, 1)} days`} · {usd(s.avgDailyBaseSpendUsd)}/day
              </Row>
              <Row label="Net, last 24 h">{usd(s.pnl24h.netUsd, true)}</Row>
              <Row label="Agent reasoning, last 24 h">{usd(s.pnl24h.inferenceUsd)}</Row>
              {s.bridge && (
                <Row label={`Bridge ${fmt(s.bridge.amountUsdc, 2)} USDC to Base`}>
                  {fmt(s.bridge.feeHbar, 2)} HBAR · {fmt(s.bridge.feeShare * 100, 1)}% fee
                </Row>
              )}
              <Row label="Swaps today">{s.counters.swapsToday}</Row>
            </dl>
            <p className="text-xs text-muted-foreground">
              Read <time dateTime={s.at} title={dateTime(s.at)}>{relTime(s.at)}</time>
              {s.errors.length > 0 && ` · ${s.errors.length} source(s) unavailable`}
            </p>
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">Swaps and bridges</h3>
              {t.swaps.length === 0 ? (
                <p className="text-sm text-muted-foreground">No swaps or bridges yet.</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {t.swaps.map((w) => {
                    const href = httpsOnly(w.explorerUrl);
                    return (
                      <li key={w.id} className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
                        <div className="flex items-center gap-2">
                          <Badge variant="spore">{w.kind === "bridge" ? "bridge" : "swap"}</Badge>
                          <span className="font-mono">
                            {w.kind === "bridge" ? `${w.amount.replace(/^-/, "")} ${w.asset} → Base` : `+${w.amount} ${w.asset}`}
                          </span>
                          <time dateTime={w.ts} title={dateTime(w.ts)} className="ml-auto text-xs text-muted-foreground">
                            {relTime(w.ts)}
                          </time>
                        </div>
                        {w.note && <p className="text-xs text-muted-foreground">{w.note}</p>}
                        {href && (
                          <ExternalLink href={href} className="font-mono text-xs">
                            {w.txId}
                          </ExternalLink>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
