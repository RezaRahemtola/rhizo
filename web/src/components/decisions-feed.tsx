import { BrainCircuitIcon, CheckCircle2Icon, ChevronRightIcon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { ListPager } from "@/components/list-pager";
import { ExternalLink } from "@/components/external-link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { httpsOnly, type Decision } from "@/lib/api";
import { dateTime, relTime } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useDecisions, useTopicMessages } from "@/lib/queries";

function prettyParams(params: string | null): string | null {
  if (!params) return null;
  try {
    return JSON.stringify(JSON.parse(params), null, 2);
  } catch {
    return params;
  }
}

const ACTION_LABEL: Record<string, string> = {
  stake_hbar: "Stake HBAR",
  swap_hbar_to_usdc: "Swap HBAR → USDC",
  swap_usdc_to_hbar: "Swap USDC → HBAR",
  bridge_to_base: "Bridge to Base",
  hold: "Hold",
};

const PAGE_SIZE = 3;

type Cycle = { id: string; ts: string; items: Decision[] };

// Rows arrive newest first; a cycle keeps its actions in the order they were decided (steps ascending).
function byCycle(rows: Decision[]): Cycle[] {
  const map = new Map<string, Cycle>();
  for (const d of rows) {
    const c = map.get(d.cycleId) ?? { id: d.cycleId, ts: d.ts, items: [] };
    c.items.unshift(d);
    map.set(d.cycleId, c);
  }
  return [...map.values()];
}

type Status = { badge?: string; detail?: string; late?: boolean };

// One outcome per action: a badge when it was not executed, the outcome text when it was.
function statusOf(d: Decision): Status {
  const o = d.outcome ?? "";
  if (o.includes("publish failed") || o.includes("not published")) return { badge: "not executed", late: true };
  if (d.dry) return { badge: "dry run, not executed" };
  if (!o || o === "held" || o === "rejected by guard") return {};
  if (o.startsWith("not executed")) return { badge: "not executed" };
  return { detail: o };
}

function reasonOf(d: Decision): string | null {
  let reason: string | null = null;
  try {
    const r = (JSON.parse(d.params ?? "null") as { reason?: unknown } | null)?.reason;
    if (typeof r === "string") reason = r;
  } catch {}
  reason ??= d.reasoning;
  if (!reason) return null;
  const first = reason.trim().split("\n")[0]!;
  return first.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? first;
}

function ActionRow({ d, verified }: { d: Decision; verified: boolean | undefined }) {
  const params = prettyParams(d.params);
  const hcsHref = httpsOnly(d.hcsMirrorUrl) ?? httpsOnly(d.hcsExplorerUrl);
  const rejected = d.guardResult?.startsWith("rejected");
  const status = statusOf(d);
  return (
    <li className="flex flex-col gap-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="spore">{ACTION_LABEL[d.action] ?? d.action}</Badge>
        {d.guardResult && (
          <Badge variant="outline" className="gap-1" title={d.guardResult}>
            {rejected ? <ShieldAlertIcon aria-hidden="true" /> : <ShieldCheckIcon aria-hidden="true" />}
            {rejected ? "blocked by guard" : "guard ok"}
          </Badge>
        )}
        {status.badge && <Badge variant="secondary">{status.badge}</Badge>}
      </div>
      {rejected && <p className="text-xs text-muted-foreground">{d.guardResult}</p>}
      {status.detail && <p className="text-xs break-words text-muted-foreground">{status.detail}</p>}
      {params && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">Parameters</summary>
          <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 font-mono">{params}</pre>
        </details>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {d.hcsSeq != null ? (
          <span className="inline-flex items-center gap-1">
            {verified && !status.late && <CheckCircle2Icon aria-label="Matches the mirror node" className="size-3.5 text-spore" />}
            {hcsHref ? (
              <ExternalLink href={hcsHref} className="font-mono">
                HCS #{d.hcsSeq}
              </ExternalLink>
            ) : (
              <span className="font-mono">HCS #{d.hcsSeq}</span>
            )}
          </span>
        ) : (
          <span>HCS: queued</span>
        )}
        {d.inputsDigest && (
          <span className="font-mono" title={`sha256 of the state the agent saw: ${d.inputsDigest}`}>
            inputs {d.inputsDigest.slice(0, 10)}
          </span>
        )}
      </div>
    </li>
  );
}

// Rows of one cycle by model turn, in order.
function bySteps(items: Decision[]): Decision[][] {
  const map = new Map<number, Decision[]>();
  for (const d of items) map.set(d.step ?? 1, [...(map.get(d.step ?? 1) ?? []), d]);
  return [...map.entries()].sort(([a], [b]) => a - b).map(([, v]) => v);
}

function StepBlock({ items, label, verified }: { items: Decision[]; label?: string; verified: (d: Decision) => boolean | undefined }) {
  const first = items[0];
  const reasoning = first?.reasoning;
  return (
    <div className="flex flex-col gap-3">
      {label && <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</h4>}
      {(first?.model || first?.escalation) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {first.model && (
            <span>
              decided by <span className="font-mono">{first.model}</span>
            </span>
          )}
          {first.escalation && <span className="break-words">escalated: {first.escalation}</span>}
        </div>
      )}
      {reasoning && <p className="text-sm whitespace-pre-line text-pretty">{reasoning}</p>}
      {first?.escalation && first.firstReasoning && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
            First pass{first.firstModel ? ` (${first.firstModel})` : ""}
          </summary>
          <p className="mt-2 whitespace-pre-line text-muted-foreground">{first.firstReasoning}</p>
        </details>
      )}
      <ol className="flex flex-col gap-2">
        {items.map((d) => (
          <ActionRow key={d.id} d={d} verified={verified(d)} />
        ))}
      </ol>
    </div>
  );
}

function CycleItem({ c, verified }: { c: Cycle; verified: (d: Decision) => boolean | undefined }) {
  const steps = bySteps(c.items);
  return (
    <li>
      <details className="group rounded-lg border">
        <summary className="flex cursor-pointer list-none items-start gap-2 p-4 select-none [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 transition-transform group-open:rotate-90" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            {c.items.map((d) => {
              const reason = reasonOf(d);
              return (
                <div key={d.id} className="flex min-w-0 items-center gap-2">
                  <Badge variant={d.guardResult?.startsWith("rejected") ? "outline" : "spore"}>{ACTION_LABEL[d.action] ?? d.action}</Badge>
                  {reason && <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{reason}</span>}
                </div>
              );
            })}
          </div>
          <time dateTime={c.ts} title={dateTime(c.ts)} className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
            {relTime(c.ts)}
          </time>
        </summary>
        <div className="flex flex-col gap-4 px-4 pb-4">
          {steps.map((items, i) => (
            <StepBlock key={items[0]!.id} items={items} verified={verified} label={steps.length > 1 ? `Step ${items[0]!.step ?? i + 1}` : undefined} />
          ))}
        </div>
      </details>
    </li>
  );
}

export function DecisionsFeed() {
  const { env, network } = useNetwork();
  const q = useDecisions(200);
  const mirror = useTopicMessages(network?.decisionsTopic, 50);
  const verified = useMemo(() => {
    const ids = new Map<number, unknown>();
    for (const m of mirror.data ?? []) ids.set(m.seq, m.body?.id);
    return (d: Decision) => (d.hcsSeq == null || !mirror.data ? undefined : ids.get(d.hcsSeq) === d.id);
  }, [mirror.data]);
  const cycles = useMemo(() => byCycle(q.data ?? []), [q.data]);
  const [page, setPage] = useState(1);
  // Resetting during render keeps the first paint of a new network on page 1.
  const [pageEnv, setPageEnv] = useState(env);
  if (env !== pageEnv) {
    setPageEnv(env);
    setPage(1);
  }
  const pages = Math.max(1, Math.ceil(cycles.length / PAGE_SIZE));
  const current = Math.min(page, pages);

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Decisions</CardTitle>
        <CardDescription>
          Each cycle the agent reads its treasury, reasons, and picks actions. Every action passes hard guardrails and is published to HCS before it runs.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorNote error={q.error} />
        {q.isPending ? (
          <Skeleton className="h-28 w-full" />
        ) : cycles.length > 0 ? (
          <ol className="flex flex-col gap-3">
            {cycles.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map((c) => (
              <CycleItem key={c.id} c={c} verified={verified} />
            ))}
          </ol>
        ) : (
          <EmptyState icon={BrainCircuitIcon} title="No decisions yet">
            {env === "testnet"
              ? "On testnet the agent only stakes its HBAR."
              : "The agent manages its own treasury: it stakes idle HBAR, swaps on SaucerSwap when it needs gas money, and bridges USDC to Base where it pays for inference."}{" "}
            Every decision, including the ones its guardrails block, lands here and on the HCS decisions topic.
          </EmptyState>
        )}
        {cycles.length > 0 && <ListPager page={current} count={cycles.length} pageSize={PAGE_SIZE} onPage={setPage} />}
      </CardContent>
    </Card>
  );
}
