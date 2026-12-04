import { useIsFetching } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { DecisionsFeed } from "@/components/decisions-feed";
import { ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { HcsLivePanel } from "@/components/hcs-live";
import { LedgerTable } from "@/components/ledger-table";
import { LiveDot } from "@/components/live-dot";
import { BalancesCard, PositionsCard } from "@/components/positions-balances";
import { Stat, toneOf } from "@/components/stat";
import { Card } from "@/components/ui/card";
import { hashscan, int, usd } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { cn } from "@/lib/utils";
import { useSummary } from "@/lib/queries";

function useUpdatedAgo(updatedAt: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!updatedAt) return "connecting";
  const s = Math.max(0, Math.round((now - updatedAt) / 1000));
  return s < 2 ? "updated just now" : `updated ${s}s ago`;
}

function Overview() {
  const s = useSummary();
  const d = s.data;
  // Mainnet only: the API returns null gas on testnet and before its first mirror node read.
  const gas = d?.gasUsd ?? null;
  const net = d?.netAfterGasUsd ?? d?.netUsd;
  return (
    <Card className="gap-0 py-0">
      <ErrorNote error={s.error} />
      <dl
        className={cn(
          "grid grid-cols-2 divide-border md:divide-x",
          gas === null ? "md:grid-cols-[1.4fr_1fr_1fr_1fr_1fr_1fr_1fr]" : "md:grid-cols-[1.4fr_1fr_1fr_1fr_1fr_1fr_1fr_1fr]",
        )}
      >
        <Stat
          size="lg"
          className="col-span-2 border-b p-5 md:col-span-1 md:border-b-0"
          label="Net P&L"
          loading={s.isPending}
          tone={toneOf(net)}
          value={net !== undefined ? usd(net, true) : undefined}
          hint={gas === null ? "revenue − costs + trading" : "revenue − costs − gas + trading"}
        />
        <Stat className="border-b p-5 md:border-b-0" label="External revenue" loading={s.isPending} value={d && usd(d.revenueUsd)} hint={d && `${int(d.paidRequests)} paid requests`} />
        <Stat className="border-b border-l p-5 md:border-b-0 md:border-l-0" label="Costs" loading={s.isPending} value={d && usd(d.costsUsd)} hint="upstream, fees" />
        {gas !== null && (
          <Stat className="border-b p-5 md:border-b-0" label="Gas (Hedera)" loading={s.isPending} value={usd(gas)} hint="network fees paid, mainnet" />
        )}
        <Stat className="p-5" label="Trading" loading={s.isPending} tone={toneOf(d?.tradingPnlUsd)} value={d && usd(d.tradingPnlUsd, true)} hint="prediction markets" />
        <Stat className="border-b border-l p-5 md:border-b-0 md:border-l-0" label="Hedera txs" loading={s.isPending} value={d && int(d.hederaTxCount)} hint="payments + HCS messages" />
        <Stat
          className="border-t p-5 md:border-t-0"
          label="Owner usage"
          loading={s.isPending}
          value={d && usd(d.ownerRevenueUsd)}
          hint={d && `${int(d.ownerRequests)} requests paid · cost ${usd(d.ownerCostUsd)} · net ${usd(d.ownerNetUsd, true)}`}
        />
        <Stat className="border-l border-t p-5 md:border-t-0 md:border-l-0" label="Capital provided" loading={s.isPending} value={d && usd(d.capitalInUsd - d.capitalOutUsd)} hint="owner funding, not revenue" />
      </dl>
    </Card>
  );
}

export function AgentPage() {
  const { env, network, infoError } = useNetwork();
  const s = useSummary();
  const fetching = useIsFetching() > 0;
  const ago = useUpdatedAgo(s.dataUpdatedAt);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6 md:py-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Agent books</h1>
          <p className="mt-1 text-muted-foreground">
            Rhizo's money in and out on Hedera {env}
            {network && (
              <>
                {" "}from account{" "}
                <ExternalLink href={hashscan.account(env, network.account)} className="font-mono text-foreground">
                  {network.account}
                </ExternalLink>
              </>
            )}
            .
          </p>
        </div>
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <LiveDot className={fetching ? "" : "opacity-60"} />
          {ago} · refreshes every 15s
        </p>
      </div>
      <ErrorNote error={infoError} />
      <Overview />
      <LedgerTable />
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_380px]">
        <DecisionsFeed />
        <HcsLivePanel />
      </div>
      <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-2">
        <PositionsCard />
        <BalancesCard />
      </div>
    </div>
  );
}
