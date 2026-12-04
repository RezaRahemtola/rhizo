import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, SearchIcon, SearchXIcon, XIcon } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { ModelCardList } from "@/components/model-cards";
import { CapabilityBadges, MAX_TOKENS_NOTE, modelPrice } from "@/components/model-info";
import { ModelLogo, ProviderLogo } from "@/components/provider-logo";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { API_URL, type Model } from "@/lib/api";
import { tokens } from "@/lib/format";
import {
  filterModels,
  onNetwork,
  providerLabel,
  providerOf,
  sortModels,
  typeOf,
  type BillingKind,
  type Capability,
  type ModelType,
  type SortDir,
  type SortKey,
} from "@/lib/model-filter";
import { useNetwork } from "@/lib/network";
import { useModels } from "@/lib/queries";
import { cn } from "@/lib/utils";

const TYPES: Array<{ key: ModelType; label: string }> = [
  { key: "chat", label: "Chat" },
  { key: "image", label: "Image" },
  { key: "speech", label: "Speech" },
];

const CAPABILITIES: Array<{ key: Capability; label: string }> = [
  { key: "vision", label: "Vision" },
  { key: "tools", label: "Tools" },
  { key: "reasoning", label: "Reasoning" },
];

const BILLING: Array<{ key: BillingKind; label: string }> = [
  { key: "free", label: "Free (flat fee)" },
  { key: "usage", label: "Usage" },
  { key: "max_tokens", label: "max_tokens-priced" },
];

const SORTS: Array<{ value: string; label: string }> = [
  { value: "name:asc", label: "Name" },
  { value: "price:asc", label: "Price: low to high" },
  { value: "price:desc", label: "Price: high to low" },
  { value: "context:desc", label: "Context: largest" },
  { value: "context:asc", label: "Context: smallest" },
];

const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 items-center gap-1 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
        pressed ? "border-spore/50 bg-spore/10 text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {pressed && <CheckIcon aria-hidden="true" className="size-3" />}
      {children}
    </button>
  );
}

function ProviderPicker({ all, selected, onChange }: { all: Array<[string, number]>; selected: string[]; onChange: (v: string[]) => void }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 rounded-full text-xs">
          {selected.length === 0 ? "All providers" : selected.length === 1 ? providerLabel(selected[0]!) : `${selected.length} providers`}
          <ChevronDownIcon aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-1">
        <ul aria-label="Providers" className="flex max-h-80 flex-col overflow-y-auto">
          {all.map(([p, n]) => {
            const on = selected.includes(p);
            return (
              <li key={p}>
                <button
                  type="button"
                  aria-pressed={on}
                  onClick={() => onChange(toggle(selected, p))}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                >
                  <span className={cn("grid size-4 place-items-center rounded-sm border", on && "border-spore bg-spore text-background")}>
                    {on && <CheckIcon aria-hidden="true" className="size-3" />}
                  </span>
                  <ProviderLogo provider={p} className="size-4" />
                  <span className="flex-1">{providerLabel(p)}</span>
                  <span className="font-mono text-xs text-muted-foreground">{n}</span>
                </button>
              </li>
            );
          })}
        </ul>
        {selected.length > 0 && (
          <div className="border-t p-1">
            <Button variant="ghost" size="sm" className="w-full justify-start text-xs" onClick={() => onChange([])}>
              Clear providers
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function SortHead({
  label,
  k,
  sortKey,
  dir,
  onSort,
  className,
}: {
  label: string;
  k: SortKey;
  sortKey: SortKey;
  dir: SortDir;
  onSort: (k: SortKey) => void;
  className?: string;
}) {
  const active = sortKey === k;
  const Icon = !active ? ArrowUpDownIcon : dir === "asc" ? ArrowUpIcon : ArrowDownIcon;
  return (
    <TableHead className={className} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={cn("inline-flex items-center gap-1 uppercase hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50", active && "text-foreground")}
      >
        {label}
        <Icon aria-hidden="true" className="size-3" />
      </button>
    </TableHead>
  );
}

function ModelName({ m }: { m: Model }) {
  return (
    <div className="flex items-center gap-2 font-medium">
      <ModelLogo id={m.id} />
      <span>{m.name}</span>
    </div>
  );
}

export function ModelsPage() {
  const q = useModels();
  const { env } = useNetwork();
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState<ModelType[]>([]);
  const [providers, setProviders] = useState<string[]>([]);
  const [caps, setCaps] = useState<Capability[]>([]);
  const [billing, setBilling] = useState<BillingKind[]>([]);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [dir, setDir] = useState<SortDir>("asc");

  const onEnv = useMemo(() => (q.data ?? []).filter((m) => onNetwork(m, env)), [q.data, env]);
  const providerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of onEnv) counts.set(providerOf(m.id), (counts.get(providerOf(m.id)) ?? 0) + 1);
    return [...counts].sort((a, b) => providerLabel(a[0]).localeCompare(providerLabel(b[0])));
  }, [onEnv]);
  const shown = useMemo(
    () => sortModels(filterModels(onEnv, { env, query, types, providers, capabilities: caps, billing }), sortKey, dir),
    [onEnv, env, query, types, providers, caps, billing, sortKey, dir],
  );
  const filtered = query !== "" || types.length > 0 || providers.length > 0 || caps.length > 0 || billing.length > 0;
  const reset = () => {
    setQuery("");
    setTypes([]);
    setProviders([]);
    setCaps([]);
    setBilling([]);
  };
  const onSort = (k: SortKey) => {
    if (k === sortKey) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSortKey(k);
      setDir(k === "context" ? "desc" : "asc");
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 md:py-14">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Models</h1>
          <p className="mt-1 text-muted-foreground">
            {q.data ? `${onEnv.length} models on ${env}.` : `Models on ${env}.`} Pay per call in USDC or HBAR, no account. Prices are in USD; HBAR: USD price +2% at the live rate.
          </p>
        </div>
        <ExternalLink href={`${API_URL}/v1/models`} className="text-sm text-muted-foreground">
          JSON
        </ExternalLink>
      </div>

      <dl className="mt-6 grid grid-cols-1 gap-3 text-sm md:grid-cols-2 lg:grid-cols-3">
        <div className="rounded-lg border bg-card p-4">
          <dt className="font-medium">Free (flat fee)</dt>
          <dd className="mt-1 text-pretty text-muted-foreground">The upstream is free. You pay one flat fee per request.</dd>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <dt className="font-medium">Usage</dt>
          <dd className="mt-1 text-pretty text-muted-foreground">
            You pay upfront for the worst case. Rhizo refunds what the call did not use, in the asset you paid with.
          </dd>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <dt className="font-medium">max_tokens-priced</dt>
          <dd className="mt-1 text-pretty text-muted-foreground">{MAX_TOKENS_NOTE}</dd>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <dt className="font-medium">Per image</dt>
          <dd className="mt-1 text-pretty text-muted-foreground">
            Image models, on POST /v1/images/generations. The price is set upfront for n images and is final once they are generated.
          </dd>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <dt className="font-medium">Per character</dt>
          <dd className="mt-1 text-pretty text-muted-foreground">
            Speech models, on POST /v1/audio/speech. The price follows the input length, with a minimum per request, and is final once the audio is ready.
          </dd>
        </div>
      </dl>

      <div className="mt-8 flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="relative flex-1">
            <span className="sr-only">Search models</span>
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name or id"
              className="h-9 w-full rounded-md border bg-background pr-3 pl-9 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
            />
          </label>
          <Select
            value={`${sortKey}:${dir}`}
            onValueChange={(v) => {
              const [k, d] = v.split(":") as [SortKey, SortDir];
              setSortKey(k);
              setDir(d);
            }}
          >
            <SelectTrigger aria-label="Sort models" className="h-9 sm:w-52">
              <SelectValue placeholder="Sort" />
            </SelectTrigger>
            <SelectContent>
              {SORTS.map((s) => (
                <SelectItem key={s.value} value={s.value}>
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Type" className="flex flex-wrap gap-2">
            {TYPES.map((t) => (
              <Chip key={t.key} pressed={types.includes(t.key)} onClick={() => setTypes(toggle(types, t.key))}>
                {t.label}
              </Chip>
            ))}
          </div>
          <span aria-hidden="true" className="mx-1 hidden h-5 w-px bg-border sm:block" />
          <ProviderPicker all={providerCounts} selected={providers} onChange={setProviders} />
          <span aria-hidden="true" className="mx-1 hidden h-5 w-px bg-border sm:block" />
          <div role="group" aria-label="Capabilities" className="flex flex-wrap gap-2">
            {CAPABILITIES.map((c) => (
              <Chip key={c.key} pressed={caps.includes(c.key)} onClick={() => setCaps(toggle(caps, c.key))}>
                {c.label}
              </Chip>
            ))}
          </div>
          <span aria-hidden="true" className="mx-1 hidden h-5 w-px bg-border sm:block" />
          <div role="group" aria-label="Billing" className="flex flex-wrap gap-2">
            {BILLING.map((b) => (
              <Chip key={b.key} pressed={billing.includes(b.key)} onClick={() => setBilling(toggle(billing, b.key))}>
                {b.label}
              </Chip>
            ))}
          </div>
          {filtered && (
            <Button variant="ghost" size="sm" className="h-8 text-xs text-muted-foreground" onClick={reset}>
              <XIcon aria-hidden="true" />
              Reset
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {q.data ? `Showing ${shown.length} of ${onEnv.length}` : " "}
        </p>
      </div>

      <Card className="mt-3 gap-0 py-0">
        <ErrorNote error={q.error} />
        {q.isPending ? (
          <div className="flex flex-col gap-3 p-5">
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : shown.length === 0 ? (
          <EmptyState icon={SearchXIcon} title="No model matches these filters" className="m-5">
            <Button variant="link" size="sm" onClick={reset}>
              Reset filters
            </Button>
          </EmptyState>
        ) : (
          <>
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <SortHead label="Model" k="name" sortKey={sortKey} dir={dir} onSort={onSort} className="pl-5" />
                    <SortHead label="Context" k="context" sortKey={sortKey} dir={dir} onSort={onSort} className="text-right" />
                    <TableHead className="hidden text-right lg:table-cell">Max output</TableHead>
                    <SortHead label="Price" k="price" sortKey={sortKey} dir={dir} onSort={onSort} className="pr-5 text-right" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((m) => {
                    const p = modelPrice(m, env);
                    const media = typeOf(m) !== "chat";
                    return (
                      <TableRow key={m.id}>
                        <TableCell className="py-2.5 pl-5 whitespace-normal">
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                            <ModelName m={m} />
                            <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                              {m.id}
                              <CopyButton value={m.id} label={`Copy model id ${m.id}`} className="size-6" />
                            </span>
                          </div>
                          {m.description && (
                            <p title={m.description} className="line-clamp-1 max-w-3xl text-xs text-muted-foreground">
                              {m.description}
                            </p>
                          )}
                          <CapabilityBadges model={m} className="mt-1" />
                        </TableCell>
                        <TableCell className="text-right font-mono tabular">{media ? "–" : tokens(m.context_length)}</TableCell>
                        <TableCell className="hidden text-right font-mono tabular lg:table-cell">
                          {!media && m.top_provider ? tokens(m.top_provider.max_completion_tokens) : "–"}
                        </TableCell>
                        <TableCell className="pr-5 text-right">
                          <span className="font-mono whitespace-nowrap tabular">{p.main}</span>
                          <span className="block text-xs text-muted-foreground">{p.unit}</span>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            <ModelCardList models={shown} env={env} className="md:hidden" />
          </>
        )}
      </Card>
    </div>
  );
}
