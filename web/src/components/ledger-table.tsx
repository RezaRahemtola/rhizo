import { useInfiniteQuery } from "@tanstack/react-query";
import { CheckCircle2Icon, CircleDashedIcon, ReceiptTextIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, httpsOnly, type LedgerEntry } from "@/lib/api";
import { CHAIN_LABEL, dateTime, KIND_LABEL, plainAmount, relTime, shortTx, usd } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useTopicMessages } from "@/lib/queries";
import { cn } from "@/lib/utils";

const PAGE = 50;
const ALL = "all";

function HcsCell({ row, onChain }: { row: LedgerEntry; onChain: boolean | undefined }) {
  if (row.hcsSeq == null) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <CircleDashedIcon aria-hidden="true" className="size-3.5" />
        queued
      </span>
    );
  }
  const href = httpsOnly(row.hcsMirrorUrl) ?? httpsOnly(row.hcsExplorerUrl);
  return (
    <span className="inline-flex items-center gap-1.5">
      {onChain && (
        <Tooltip>
          <TooltipTrigger asChild>
            <CheckCircle2Icon aria-label="Matches the mirror node" className="size-3.5 text-spore" />
          </TooltipTrigger>
          <TooltipContent>The mirror node holds message #{row.hcsSeq} with this entry's id.</TooltipContent>
        </Tooltip>
      )}
      {href ? (
        <ExternalLink href={href} className="font-mono text-xs">
          #{row.hcsSeq}
        </ExternalLink>
      ) : (
        <span className="font-mono text-xs">#{row.hcsSeq}</span>
      )}
    </span>
  );
}

// A sale's amount column shows the net margin; this lists paid, refund, upstream cost and margin.
function SaleBreakdown({ row }: { row: LedgerEntry }) {
  const n = (v: string | null | undefined) => Number(v ?? 0);
  // A null cost or margin means unknown (a sale cut off mid-request), not zero.
  const known = (v: string | null | undefined) => (v == null ? "unknown" : usd(Number(v)));
  return (
    <span className="ml-auto flex max-w-64 flex-wrap justify-end gap-x-1.5 text-xs font-normal text-muted-foreground">
      <span className="whitespace-nowrap">paid {usd(n(row.amount))}</span>
      {n(row.refundAmount) > 0 && <span className="whitespace-nowrap">· refund {usd(n(row.refundAmount))}</span>}
      {(row.upstreamCost == null || n(row.upstreamCost) > 0) && <span className="whitespace-nowrap">· upstream {known(row.upstreamCost)}</span>}
      <span className="whitespace-nowrap">· net {known(row.margin)}</span>
    </span>
  );
}

function AmountCell({ row: r }: { row: LedgerEntry }) {
  if (r.saleStatus) {
    const net = r.margin == null ? null : Number(r.margin);
    return (
      <TableCell className={cn("text-right font-mono tabular", net != null && (net > 0 ? "text-positive" : net < 0 && "text-negative"))}>
        <span title={`paid ${r.amount} ${r.asset}`}>{net == null ? "unknown" : usd(net, true)}</span>
        <SaleBreakdown row={r} />
      </TableCell>
    );
  }
  const native = !["USDC", "USDT", "USD"].includes(r.asset);
  return (
    <TableCell className={cn("text-right font-mono tabular", r.usdValue > 0 ? "text-positive" : r.usdValue < 0 && "text-negative")}>
      {native ? (
        <>
          <span title={`${r.amount} ${r.asset}`}>
            {r.usdValue < 0 ? "−" : r.usdValue > 0 ? "+" : ""}
            {plainAmount(r.amount)} {r.asset}
          </span>
          <span className="block text-xs font-normal text-muted-foreground">≈ {usd(Math.abs(r.usdValue))}</span>
        </>
      ) : (
        <>
          <span title={`${r.amount} ${r.asset}`}>{usd(r.usdValue, true)}</span>
          <span className="ml-1 text-xs text-muted-foreground">{r.asset}</span>
        </>
      )}
    </TableCell>
  );
}

function SaleLinks({ row }: { row: LedgerEntry }) {
  const up = httpsOnly(row.upstreamExplorerUrl);
  const refund = httpsOnly(row.refundExplorerUrl);
  const computed = !up && Number(row.upstreamCost ?? 0) > 0;
  if (!up && !refund && !computed) return null;
  return (
    <span className="mt-0.5 flex flex-col whitespace-nowrap text-xs text-muted-foreground">
      {up && (
        <ExternalLink href={up} className="font-mono" title={row.upstreamTx ?? undefined}>
          upstream {shortTx(row.upstreamTx ?? "")}
        </ExternalLink>
      )}
      {computed && <span>upstream computed, link pending</span>}
      {refund && (
        <ExternalLink href={refund} className="font-mono" title={row.refundTx ?? undefined}>
          refund {shortTx(row.refundTx ?? "")}
        </ExternalLink>
      )}
    </span>
  );
}

export function LedgerTable() {
  const { env, network, info } = useNetwork();
  const [kind, setKind] = useState(ALL);
  const [chain, setChain] = useState(ALL);

  const q = useInfiniteQuery({
    queryKey: ["entries", env],
    queryFn: ({ pageParam }) => api.entries(env, PAGE, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.length < PAGE ? undefined : pages.length * PAGE),
    enabled: !!info,
  });
  const mirror = useTopicMessages(network?.ledgerTopic, 100);

  const rows = useMemo(() => q.data?.pages.flat() ?? [], [q.data]);
  const kinds = useMemo(() => [...new Set(rows.map((r) => r.kind))].sort(), [rows]);
  const chains = useMemo(() => [...new Set(rows.map((r) => r.chain))].sort(), [rows]);
  const visible = rows.filter((r) => (kind === ALL || r.kind === kind) && (chain === ALL || r.chain === chain));
  const onChain = useMemo(() => {
    const ids = new Map<number, unknown>();
    for (const m of mirror.data ?? []) ids.set(m.seq, m.body?.id);
    return (r: LedgerEntry) => (r.hcsSeq == null || !mirror.data ? undefined : ids.get(r.hcsSeq) === r.id);
  }, [mirror.data]);

  return (
    <Card className="gap-4">
      <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
        <CardTitle>Ledger</CardTitle>
        <CardDescription>Every payment in and every cost out, with its on-chain transaction and HCS message.</CardDescription>
        <CardAction className="flex flex-wrap justify-end gap-2 max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:justify-self-start">
          <Select value={kind} onValueChange={setKind}>
            <SelectTrigger aria-label="Filter by kind" className="min-w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All kinds</SelectItem>
              {kinds.map((k) => (
                <SelectItem key={k} value={k}>
                  {KIND_LABEL[k] ?? k}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={chain} onValueChange={setChain}>
            <SelectTrigger aria-label="Filter by chain" className="min-w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All chains</SelectItem>
              {chains.map((c) => (
                <SelectItem key={c} value={c}>
                  {CHAIN_LABEL[c] ?? c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-0">
        <div className="px-5">
          <ErrorNote error={q.error} />
        </div>
        {q.isPending ? (
          <div className="flex flex-col gap-2 px-5">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="px-5">
            <EmptyState icon={ReceiptTextIcon} title={rows.length === 0 ? `No entries on ${env} yet` : "No entries match these filters"}>
              {rows.length === 0
                ? "Entries appear here as soon as a paid request settles."
                : "Try another kind or chain."}
            </EmptyState>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-5">Time</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Chain</TableHead>
                <TableHead>Counterparty</TableHead>
                <TableHead>Transaction</TableHead>
                <TableHead className="pr-5">HCS</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-5">
                    <time dateTime={r.ts} title={dateTime(r.ts)} className="text-muted-foreground">
                      {relTime(r.ts)}
                    </time>
                  </TableCell>
                  <TableCell>
                    {KIND_LABEL[r.kind] ?? r.kind}
                    {r.saleStatus && r.saleStatus !== "final" && (
                      <span className="ml-1 text-xs text-muted-foreground">({r.saleStatus.replace("_", " ")})</span>
                    )}
                    {r.model && <span className="block font-mono text-xs text-muted-foreground">{r.model}</span>}
                  </TableCell>
                  <AmountCell row={r} />
                  <TableCell>{CHAIN_LABEL[r.chain] ?? r.chain}</TableCell>
                  <TableCell className="font-mono text-xs whitespace-nowrap">
                    {r.counterparty ? <span title={r.counterparty}>{shortTx(r.counterparty)}</span> : <span className="text-muted-foreground">-</span>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {httpsOnly(r.explorerUrl) ? (
                      <ExternalLink href={httpsOnly(r.explorerUrl)} className="font-mono text-xs" title={r.txId ?? undefined}>
                        {r.txId ? shortTx(r.txId) : "view"}
                      </ExternalLink>
                    ) : r.txId ? (
                      <span className="font-mono text-xs" title={r.txId}>
                        {shortTx(r.txId)}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">{r.linkStatus === "pending" ? "pending" : "-"}</span>
                    )}
                    {r.saleStatus && <SaleLinks row={r} />}
                  </TableCell>
                  <TableCell className="pr-5">
                    <HcsCell row={r} onChain={onChain(r)} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {q.hasNextPage && (
          <div className="px-5">
            <Button variant="outline" size="sm" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
              {q.isFetchingNextPage ? "Loading…" : "Load older entries"}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
