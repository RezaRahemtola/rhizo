import { CoinsIcon } from "lucide-react";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { hashscan, usd } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useBaseBalance, useTreasury } from "@/lib/queries";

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
  const base = useBaseBalance(env);
  const aave = s?.aave && s.aave.valueUsd > 0 ? s.aave : null;

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Treasury</CardTitle>
        <CardDescription>What the agent manages on its own.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ErrorNote error={q.error} />
        {q.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : !s ? (
          <EmptyState icon={CoinsIcon} title="No treasury reading yet">
            The first observation appears once the API has read the mirror node and the price feeds.
          </EmptyState>
        ) : (
          <dl className="flex flex-col gap-1.5">
            <Row label="Staking">
              {staked == null ? (
                "not staked"
              ) : (
                <>
                  <ExternalLink href={hashscan.node(env, staked)} title={nodeName(staked)}>
                    node {staked}
                  </ExternalLink>
                  {f?.node && ` · ${fmt(f.node.yearlyPct, 2)}%/yr`}
                  {f && ` · ${f.earning ? "earning" : "not earning"}`}
                </>
              )}
            </Row>
            {!stakingOnly && (
              <>
                <Row label="HBAR/USD">{fmt(s.prices.chainlinkHbarUsd ?? s.prices.saucerHbarUsd, 4)}</Row>
                <Row label="Base runway">{s.baseRunwayDays == null ? "n/a" : `${fmt(s.baseRunwayDays, 0)} days`}</Row>
                {s.bridge && (
                  <Row label="Bridge to Base">
                    {fmt(s.bridge.amountUsdc, 2)} USDC · {fmt(s.bridge.feeShare * 100, 1)}% fee
                  </Row>
                )}
              </>
            )}
            {aave && (
              <Row label="Aave">
                {base.data ? (
                  <ExternalLink href={`https://basescan.org/address/${base.data.address}`}>{usd(aave.valueUsd)}</ExternalLink>
                ) : (
                  usd(aave.valueUsd)
                )}
                {` · ${fmt(aave.apr * 100, 2)}% APR · ${usd(aave.earnedUsd, true)}`}
              </Row>
            )}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
