import { useIsFetching } from "@tanstack/react-query";
import { type ComponentProps, useEffect, useState } from "react";
import { DecisionsFeed } from "@/components/decisions-feed";
import { ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { CapitalInfo } from "@/components/capital-info";
import { GasInfo } from "@/components/gas-info";
import { HcsLivePanel } from "@/components/hcs-live";
import { LedgerTable } from "@/components/ledger-table";
import { PnlButton } from "@/components/pnl-button";
import { LiveDot } from "@/components/live-dot";
import { AaveCard } from "@/components/aave-card";
import { BalancesCard } from "@/components/balances-card";
import { TreasuryCard } from "@/components/treasury-card";
import { Stat, toneOf } from "@/components/stat";
import { Card } from "@/components/ui/card";
import { hashscan, int, plural, usd, usdExact } from "@/lib/format";
import { useNetwork } from "@/lib/network";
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

function Cell(props: ComponentProps<typeof Stat>) {
  return (
    <Card className="min-w-0 gap-0 p-4">
      <Stat {...props} />
    </Card>
  );
}

const capital = (d: { capitalInUsd: number; capitalOutUsd: number }) => Math.round((d.capitalInUsd - d.capitalOutUsd) * 1e6) / 1e6;

function Overview({ includeSetup }: { includeSetup: boolean }) {
  const { env, network } = useNetwork();
  const s = useSummary();
  const d = s.data;
  // The API returns null gas before its first mirror node read.
  const excl = !includeSetup && d?.operatingGasUsd != null && d.netAfterOperatingGasUsd != null;
  const gas = excl ? d!.operatingGasUsd! : (d?.gasUsd ?? null);
  const net = excl ? d!.netAfterOperatingGasUsd! : (d?.netAfterGasUsd ?? d?.netUsd);
  const gasHbar = excl ? d?.operatingGasHbar : d?.gasHbar;
  return (
    <div className="flex flex-col gap-4">
      <ErrorNote error={s.error} />
      <Card className="gap-0 p-5 sm:p-6">
        <Stat
          size="lg"
          label="Net P&L"
          loading={s.isPending}
          tone={toneOf(net)}
          value={
            net !== undefined ? (
              <>
                {usd(net, true)}
                <PnlButton env={env} includeSetup={includeSetup} />
              </>
            ) : undefined
          }
          title={net !== undefined ? usdExact(net, true) : undefined}
          hint={excl ? "net profit after all expenses, excl. one-time setup" : "net profit after all expenses"}
        />
      </Card>
      <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Cell label="External revenue" loading={s.isPending} value={d && usd(d.revenueUsd)} title={d && usdExact(d.revenueUsd)} hint={d && plural(d.paidRequests, "paid request")} />
        <Cell label="Costs" loading={s.isPending} value={d && usd(d.costsUsd)} title={d && usdExact(d.costsUsd)} hint={d?.agentInferenceUsd ? `incl. agent reasoning ${usd(d.agentInferenceUsd)} · owner costs in Owner usage` : "customers only · owner costs in Owner usage"} />
        {gas !== null && (
          <Cell
            label="Gas (Hedera)"
            loading={s.isPending}
            value={
              <>
                {usd(gas)}
                {gasHbar && <GasInfo hbar={gasHbar} usdTotal={gas} env={env} account={network?.account} excludeSetup={excl} />}
              </>
            }
            hint={excl ? `excl. setup ${usd(d!.setupGasUsd ?? 0)}` : env === "mainnet" ? "network fees paid, mainnet" : "network fees paid, valued at the mainnet HBAR rate"}
          />
        )}
        <Cell label="Agent reasoning" loading={s.isPending} value={d && usd(d.agentInferenceUsd ?? 0)} title={d && usdExact(d.agentInferenceUsd ?? 0)} hint="its own LLM calls, paid upstream at cost · in Costs" />
        {d && d.computeCredits.count > 0 && (
          <Cell
            label="Compute credits"
            value={usd(d.computeCredits.revenueUsd)}
            title={usdExact(d.computeCredits.revenueUsd)}
            hint={`${plural(d.computeCredits.count, "sale")} · cost ${usd(d.computeCredits.costUsd)} · margin ${usd(d.computeCredits.marginUsd, true)}`}
          />
        )}
        <Cell label="Hedera txs" loading={s.isPending} value={d && int(d.hederaTxCount)} hint="payments + HCS messages" />
        <Cell
          label="Owner usage"
          loading={s.isPending}
          value={d && usd(d.ownerRevenueUsd)}
          title={d && usdExact(d.ownerRevenueUsd)}
          hint={d && `${plural(d.ownerRequests, "request")} paid · cost ${usd(d.ownerCostUsd)}${d.ownerGasUsd ? ` (gas ${usd(d.ownerGasUsd)})` : ""} · net ${usd(d.ownerNetUsd, true)}`}
        />
        <Cell
          label="Capital provided"
          loading={s.isPending}
          value={
            d && (
              <>
                {usd(capital(d))}
                <CapitalInfo items={d.capitalBreakdown ?? []} usdTotal={capital(d)} />
              </>
            )
          }
          title={d && usdExact(capital(d))}
          hint="owner funding, not revenue"
        />
      </dl>
    </div>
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
      <AgentBooks />
    </div>
  );
}

/** P&L, ledger, decisions and wallets of the backend and network in context. */
export function AgentBooks() {
  const [includeSetup, setIncludeSetup] = useState(true);
  return (
    <>
      <Overview includeSetup={includeSetup} />
      <LedgerTable includeSetup={includeSetup} onIncludeSetupChange={setIncludeSetup} />
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_380px]">
        <DecisionsFeed />
        <HcsLivePanel />
      </div>
      <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-2">
        <TreasuryCard />
        <BalancesCard />
        <AaveCard />
      </div>
    </>
  );
}
