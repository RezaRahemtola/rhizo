import { BrainCircuitIcon, CheckCircle2Icon, ShieldCheckIcon } from "lucide-react";
import { useMemo } from "react";
import { EmptyState, ErrorNote } from "@/components/empty-state";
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

function DecisionItem({ d, verified }: { d: Decision; verified: boolean | undefined }) {
  const params = prettyParams(d.params);
  const hcsHref = httpsOnly(d.hcsMirrorUrl) ?? httpsOnly(d.hcsExplorerUrl);
  return (
    <li className="flex flex-col gap-2 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="spore" className="font-mono">
          {d.action}
        </Badge>
        {d.guardResult && (
          <Badge variant="outline" className="gap-1">
            <ShieldCheckIcon aria-hidden="true" />
            {d.guardResult}
          </Badge>
        )}
        {d.outcome && <Badge variant="secondary">{d.outcome}</Badge>}
        <time dateTime={d.ts} title={dateTime(d.ts)} className="ml-auto text-xs text-muted-foreground">
          {relTime(d.ts)}
        </time>
      </div>
      {d.reasoning && <p className="text-sm text-pretty">{d.reasoning}</p>}
      {params && (
        <details className="group text-xs">
          <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">Parameters</summary>
          <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 font-mono">{params}</pre>
        </details>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="font-mono">cycle {d.cycleId.slice(0, 8)}</span>
        {d.hcsSeq != null ? (
          <span className="inline-flex items-center gap-1">
            {verified && <CheckCircle2Icon aria-label="Matches the mirror node" className="size-3.5 text-spore" />}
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
      </div>
    </li>
  );
}

export function DecisionsFeed() {
  const { network } = useNetwork();
  const q = useDecisions(20);
  const mirror = useTopicMessages(network?.decisionsTopic, 50);
  const verified = useMemo(() => {
    const ids = new Map<number, unknown>();
    for (const m of mirror.data ?? []) ids.set(m.seq, m.body?.id);
    return (d: Decision) => (d.hcsSeq == null || !mirror.data ? undefined : ids.get(d.hcsSeq) === d.id);
  }, [mirror.data]);

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Decisions</CardTitle>
        <CardDescription>What the agent decided, why, and whether its guardrails allowed it. Each one is published to HCS.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorNote error={q.error} />
        {q.isPending ? (
          <Skeleton className="h-28 w-full" />
        ) : q.data && q.data.length > 0 ? (
          <ol className="flex flex-col gap-3">
            {q.data.map((d) => (
              <DecisionItem key={d.id} d={d} verified={verified(d)} />
            ))}
          </ol>
        ) : (
          <EmptyState icon={BrainCircuitIcon} title="The agent loop is not running yet">
            Next, Rhizo starts a decision loop: it reads prediction markets, sizes positions against hard risk limits and trades
            with the money it earned. Every decision, including the ones its guardrails block, lands here and on the HCS
            decisions topic.
          </EmptyState>
        )}
      </CardContent>
    </Card>
  );
}
