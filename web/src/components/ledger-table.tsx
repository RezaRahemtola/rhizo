import { useInfiniteQuery } from "@tanstack/react-query";
import { CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, CircleDashedIcon, ReceiptTextIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { ChainName } from "@/components/chain-icon";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from "@/components/ui/pagination";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, httpsOnly, type LedgerEntry } from "@/lib/api";
import { dateTime, KIND_LABEL, plainAmount, relTime, shortTx, usd, usdExact } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useTopicMessages } from "@/lib/queries";
import { cn } from "@/lib/utils";

const PAGE = 50;
const PAGE_SIZE = 10;
const ALL = "all";

const PROVIDER_NAME: Record<string, string> = { blockrun: "BlockRun", libertai: "LibertAI" };
function HcsCell({ row, onChain }: { row: LedgerEntry; onChain: boolean | undefined }) {
  if (row.kind === "setup_cost") return <span className="text-xs text-muted-foreground">-</span>;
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

function AmountCell({ row: r }: { row: LedgerEntry }) {
  if (r.saleStatus) {
    const net = r.margin == null ? null : Number(r.margin);
    return (
      <TableCell className={cn("text-right font-mono tabular", net != null && (net > 0 ? "text-positive" : net < 0 && "text-negative"))}>
        <span title={`paid ${plainAmount(r.amount)} ${r.asset}`}>{net == null ? "unknown" : usd(net, true)}</span>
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

const isCapital = (r: LedgerEntry) => r.kind === "capital_in" || r.kind === "capital_out";
const isSetup = (r: LedgerEntry) => r.kind === "setup_cost";
const hasDetails = (r: LedgerEntry) => !!r.saleStatus || isCapital(r) || isSetup(r);

function TxLink({ url, tx, pending }: { url: string | null | undefined; tx: string | null | undefined; pending?: string }) {
  const href = httpsOnly(url);
  if (href) {
    return (
      <ExternalLink href={href} className="font-mono text-xs" title={tx ?? undefined}>
        {tx ? shortTx(tx) : "view"}
      </ExternalLink>
    );
  }
  if (tx) {
    return (
      <span className="font-mono text-xs" title={tx}>
        {shortTx(tx)}
      </span>
    );
  }
  return <span className="text-xs text-muted-foreground">{pending ?? "-"}</span>;
}

// Full precision with trailing zeros trimmed down to cents, so $0.014264 is not rounded to $0.0143.
const exact = (v: number, signed = false) => usdExact(v, signed).replace(/(\.\d\d\d*?)0+$/, "$1");

// `column` right-aligns the amount in a narrow column so a group of sub-rows lines up.
function SubRow({ label, amount, tone, column, children }: { label: string; amount?: string; tone?: "positive" | "negative"; column?: boolean; children?: ReactNode }) {
  return (
    <li className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-baseline gap-x-3 py-1.5 text-sm sm:grid-cols-[11rem_minmax(0,1fr)]">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        {amount && <span className={cn("font-mono tabular", column && "min-w-24 sm:text-right", tone === "positive" && "text-positive", tone === "negative" && "text-negative")}>{amount}</span>}
        {children && <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 break-words">{children}</span>}
      </span>
    </li>
  );
}

function SaleDetails({ row: r }: { row: LedgerEntry }) {
  const n = (v: string | null | undefined) => Number(v ?? 0);
  const refund = n(r.refundAmount);
  const upstreamUnknown = r.upstreamCost == null;
  const upstream = n(r.upstreamCost);
  const net = r.margin == null ? null : Number(r.margin);
  const hbar = r.asset === "HBAR";
  const paidUsd = r.paidUsd == null ? null : Number(r.paidUsd);
  const refundUsd = paidUsd != null && n(r.amount) > 0 ? (refund / n(r.amount)) * paidUsd : null;
  const hbarUsd = (v: number | null) => v != null && <span className="text-xs text-muted-foreground">≈ {exact(v)}</span>;
  return (
    <>
      <SubRow column label="Customer payment" amount={hbar ? `${plainAmount(r.amount)} ℏ` : exact(n(r.amount))}>
        {hbar && hbarUsd(paidUsd)}
        <TxLink url={r.explorerUrl} tx={r.txId} pending={r.linkStatus === "pending" ? "pending" : undefined} />
      </SubRow>
      {refund > 0 && (
        <SubRow column label="Refund" amount={hbar ? `−${plainAmount(r.refundAmount ?? "0")} ℏ` : exact(-refund)} tone="negative">
          {hbar && hbarUsd(refundUsd)}
          <TxLink url={r.refundExplorerUrl} tx={r.refundTx} pending="no transaction" />
        </SubRow>
      )}
      {(upstreamUnknown || upstream > 0) && (
        <SubRow column label={r.upstreamProvider ? `Upstream (${PROVIDER_NAME[r.upstreamProvider] ?? r.upstreamProvider})` : "Upstream"} amount={upstreamUnknown ? "unknown" : exact(-upstream)} tone={upstreamUnknown ? undefined : "negative"}>
          {!upstreamUnknown && <TxLink url={r.upstreamExplorerUrl} tx={r.upstreamTx} pending={r.upstreamLink === "unmatched" ? "no matching Base transfer" : "computed, link pending"} />}
        </SubRow>
      )}
      <SubRow column label="Net" amount={net == null ? "unknown" : exact(net, true)} tone={net != null && net !== 0 ? (net > 0 ? "positive" : "negative") : undefined} />
      {r.note && (
        <SubRow label="Note">
          <span className="text-xs">{r.note}</span>
        </SubRow>
      )}
    </>
  );
}

function CapitalDetails({ row: r, onChain }: { row: LedgerEntry; onChain: boolean | undefined }) {
  const native = !["USDC", "USDT", "USD"].includes(r.asset);
  return (
    <>
      <SubRow label="Original amount" amount={`${plainAmount(r.amount)} ${r.asset}`} />
      <SubRow label="USD valuation" amount={usd(Math.abs(r.usdValue))}>
        {native && <span className="text-xs text-muted-foreground">at the time of the transfer</span>}
      </SubRow>
      {r.note && <SubRow label="Valued as">{<span className="text-xs">{r.note}</span>}</SubRow>}
      <SubRow label="HCS message">
        <HcsCell row={r} onChain={onChain} />
      </SubRow>
    </>
  );
}

function SetupDetails({ row: r }: { row: LedgerEntry }) {
  return (
    <>
      <SubRow label="Type">
        <span className="text-xs">
          {r.note}
          {r.gasType && <span className="ml-1.5 font-mono text-muted-foreground max-sm:ml-0 max-sm:block">{r.gasType}</span>}
        </span>
      </SubRow>
      <SubRow label="Fee" amount={`${plainAmount(r.amount)} ${r.asset}`} />
      <SubRow label="Fee in USD" amount={exact(Math.abs(r.usdValue))}>
        <span className="text-xs text-muted-foreground">at today's rate</span>
      </SubRow>
      <SubRow label="Transaction">
        <TxLink url={r.explorerUrl} tx={r.txId} />
      </SubRow>
    </>
  );
}

function LedgerRow({ row: r, onChain, open, onToggle }: { row: LedgerEntry; onChain: boolean | undefined; open: boolean; onToggle: () => void }) {
  const details = hasDetails(r);
  const panel = `ledger-details-${r.id}`;
  return (
    <>
      <TableRow data-state={open ? "open" : undefined}>
        <TableCell className="w-8 pr-0 pl-3">
          {details && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={panel}
              aria-label={open ? "Hide details" : "Show details"}
              onClick={onToggle}
              className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <ChevronRightIcon aria-hidden="true" className={cn("size-4 transition-transform", open && "rotate-90")} />
            </button>
          )}
        </TableCell>
        <TableCell>
          <time dateTime={r.ts} title={dateTime(r.ts)} className="text-muted-foreground">
            {relTime(r.ts)}
          </time>
        </TableCell>
        <TableCell>
          {isSetup(r) ? (r.note ? `Setup costs (${r.note})` : "Setup costs") : (KIND_LABEL[r.kind] ?? r.kind)}
          {r.saleStatus && r.saleStatus !== "final" && <span className="ml-1 text-xs text-muted-foreground">({r.saleStatus.replace("_", " ")})</span>}
          {r.model && <span className="block font-mono text-xs text-muted-foreground">{r.model}</span>}
        </TableCell>
        <AmountCell row={r} />
        <TableCell className="whitespace-nowrap">
          <ChainName chain={r.chain} />
        </TableCell>
        <TableCell className="font-mono text-xs whitespace-nowrap">
          {r.counterparty ? <span title={r.counterparty}>{shortTx(r.counterparty)}</span> : <span className="text-muted-foreground">-</span>}
        </TableCell>
        <TableCell className="whitespace-nowrap">
          <TxLink url={r.explorerUrl} tx={r.txId} pending={r.linkStatus === "pending" ? "pending" : undefined} />
        </TableCell>
        <TableCell className="pr-5">
          <HcsCell row={r} onChain={onChain} />
        </TableCell>
      </TableRow>
      {details && open && (
        <TableRow id={panel} className="bg-muted/30 hover:bg-muted/30">
          <TableCell colSpan={8} className="py-1 pl-3 whitespace-normal">
            {/* Sticky and viewport-wide so the sub-rows stay in view while the table scrolls sideways. */}
            <ul className="sticky left-0 w-[min(100%,calc(100vw-4rem))] pl-8">{r.saleStatus ? <SaleDetails row={r} /> : isSetup(r) ? <SetupDetails row={r} /> : <CapitalDetails row={r} onChain={onChain} />}</ul>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

const SETUP_KIND = "setup_cost";

// Page numbers with the first, last and current +-1 always shown; gaps collapse to an ellipsis.
function pageItems(page: number, total: number): (number | "gap")[] {
  const keep = [...new Set([1, total, page - 1, page, page + 1])].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out: (number | "gap")[] = [];
  keep.forEach((p, i) => {
    const prev = keep[i - 1];
    if (prev !== undefined && p - prev === 2) out.push(prev + 1);
    else if (prev !== undefined && p - prev > 2) out.push("gap");
    out.push(p);
  });
  return out;
}

function LedgerPager({ page, count, onPage }: { page: number; count: number; onPage: (p: number) => void }) {
  const pages = Math.ceil(count / PAGE_SIZE);
  const from = (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(page * PAGE_SIZE, count);
  return (
    <div className="flex flex-col items-center justify-between gap-3 px-5 sm:flex-row">
      <p className="text-sm text-muted-foreground tabular" aria-live="polite">
        Showing {from}–{to} of {count}
      </p>
      {pages > 1 && (
        <Pagination className="mx-0 w-auto">
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious disabled={page === 1} onClick={() => onPage(page - 1)} />
            </PaginationItem>
            {pageItems(page, pages).map((p, i) => (
              <PaginationItem key={p === "gap" ? `gap-${i}` : p}>
                {p === "gap" ? (
                  <PaginationEllipsis />
                ) : (
                  <PaginationLink isActive={p === page} aria-label={`Go to page ${p}`} onClick={() => onPage(p)}>
                    {p}
                  </PaginationLink>
                )}
              </PaginationItem>
            ))}
            <PaginationItem>
              <PaginationNext disabled={page === pages} onClick={() => onPage(page + 1)} />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  );
}

function KindFilter({ kinds, hidden, onToggle }: { kinds: string[]; hidden: ReadonlySet<string>; onToggle: (kind: string) => void }) {
  const shown = kinds.length - kinds.filter((k) => hidden.has(k)).length;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" aria-label="Filter by kind" className="min-w-32 justify-between font-normal">
          {shown === kinds.length ? "All kinds" : `${shown} of ${kinds.length} kinds`}
          <ChevronDownIcon aria-hidden="true" className="size-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-52 p-1">
        <ul>
          {kinds.map((k) => (
            <li key={k}>
              <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent">
                <input type="checkbox" className="size-4 accent-primary" checked={!hidden.has(k)} onChange={() => onToggle(k)} />
                {k === SETUP_KIND ? "Setup costs" : (KIND_LABEL[k] ?? k)}
              </label>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

export function LedgerTable({ includeSetup, onIncludeSetupChange }: { includeSetup: boolean; onIncludeSetupChange: (on: boolean) => void }) {
  const { env, network, info } = useNetwork();
  const [hiddenKinds, setHiddenKinds] = useState<ReadonlySet<string>>(new Set());
  const [chain, setChain] = useState(ALL);
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const toggle = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const q = useInfiniteQuery({
    queryKey: ["entries", env],
    queryFn: ({ pageParam }) => api.entries(env, PAGE, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.length < PAGE ? undefined : pages.length * PAGE),
    enabled: !!info,
  });
  // Filters and paging run client-side, so every API page is loaded.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  // Resetting during render keeps the first paint of a new filter on page 1.
  const [pageKey, setPageKey] = useState("");
  const key = `${env}|${chain}|${includeSetup}|${[...hiddenKinds].sort().join(",")}`;
  if (key !== pageKey) {
    setPageKey(key);
    setPage(1);
  }
  const mirror = useTopicMessages(network?.ledgerTopic, 100);

  const rows = useMemo(() => q.data?.pages.flat() ?? [], [q.data]);
  const kinds = useMemo(() => [...new Set(rows.map((r) => r.kind))].sort(), [rows]);
  // Setup costs are filtered by the page-level toggle so the overview cards follow it.
  const hidden = useMemo(() => (includeSetup ? hiddenKinds : new Set([...hiddenKinds, SETUP_KIND])), [hiddenKinds, includeSetup]);
  const toggleKind = (k: string) => {
    if (k === SETUP_KIND) return onIncludeSetupChange(!includeSetup);
    setHiddenKinds((prev) => {
      const next = new Set(prev);
      if (!next.delete(k)) next.add(k);
      return next;
    });
  };
  const chains = useMemo(() => [...new Set(rows.map((r) => r.chain))].sort(), [rows]);
  const visible = rows.filter((r) => !hidden.has(r.kind) && (chain === ALL || r.chain === chain));
  const pages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const pageRows = visible.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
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
          <KindFilter kinds={kinds} hidden={hidden} onToggle={toggleKind} />
          <Select value={chain} onValueChange={setChain}>
            <SelectTrigger aria-label="Filter by chain" className="min-w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All chains</SelectItem>
              {chains.map((c) => (
                <SelectItem key={c} value={c}>
                  <ChainName chain={c} />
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
                <TableHead className="w-8 pr-0 pl-3">
                  <span className="sr-only">Details</span>
                </TableHead>
                <TableHead>Time</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Chain</TableHead>
                <TableHead>Counterparty</TableHead>
                <TableHead>Transaction</TableHead>
                <TableHead className="pr-5">HCS</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageRows.map((r) => (
                <LedgerRow key={r.id} row={r} onChain={onChain(r)} open={expanded.has(r.id)} onToggle={() => toggle(r.id)} />
              ))}
            </TableBody>
          </Table>
        )}
        {visible.length > 0 && <LedgerPager page={current} count={visible.length} onPage={setPage} />}
      </CardContent>
    </Card>
  );
}
