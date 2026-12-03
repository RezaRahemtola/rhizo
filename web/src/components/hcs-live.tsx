import { RadioTowerIcon } from "lucide-react";
import { ExternalLink } from "@/components/external-link";
import { EmptyState, ErrorNote } from "@/components/empty-state";
import { LiveDot } from "@/components/live-dot";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { TopicMessage } from "@/lib/api";
import { consensusDate, hashscan, KIND_LABEL, relTime } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useTopicMessages } from "@/lib/queries";

function summarize(m: TopicMessage): string {
  const b = m.body;
  if (!b) return m.raw;
  if (b.t === "decision") return `${String(b.act ?? "decision")}${b.why ? `: ${String(b.why)}` : ""}`;
  const amt = b.amt != null ? `${String(b.amt)} ${String(b.asset ?? "")}`.trim() : "";
  return [amt, b.chain ? `on ${String(b.chain)}` : "", b.why ? `· ${String(b.why)}` : ""].filter(Boolean).join(" ");
}

export function HcsLivePanel({ limit = 8 }: { limit?: number }) {
  const { env, network, mirrorBase } = useNetwork();
  const topic = network?.ledgerTopic;
  const q = useTopicMessages(topic, limit);

  return (
    <Card className="gap-4">
      <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
        <CardTitle className="flex items-center gap-2">
          <LiveDot />
          Live on HCS
        </CardTitle>
        <CardDescription>
          Latest ledger messages, read straight from the Hedera mirror node. Not from Rhizo's API.
        </CardDescription>
        {topic && (
          <CardAction className="max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:justify-self-start">
            <ExternalLink href={hashscan.topic(env, topic)} className="font-mono text-xs text-muted-foreground">
              {topic}
            </ExternalLink>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorNote error={q.error} />
        {!topic ? (
          <EmptyState icon={RadioTowerIcon} title="No ledger topic on this network">
            Rhizo publishes to HCS once a ledger topic is configured for {env}.
          </EmptyState>
        ) : q.isPending ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : q.data && q.data.length === 0 ? (
          <EmptyState icon={RadioTowerIcon} title="No messages yet">
            The first paid request will show up here a few seconds after it settles.
          </EmptyState>
        ) : (
          <ol className="flex flex-col" aria-label={`Latest messages on topic ${topic}`}>
            {q.data?.map((m) => {
              const kind = typeof m.body?.t === "string" ? m.body.t : "message";
              return (
                <li key={m.seq} className="group relative flex gap-3 pb-3 last:pb-0">
                  <span aria-hidden="true" className="absolute top-5 bottom-0 left-[5px] w-px bg-border group-last:hidden" />
                  <span aria-hidden="true" className="relative mt-1.5 size-[11px] shrink-0 rounded-full border-2 border-spore bg-background" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <ExternalLink
                        href={`${mirrorBase}/api/v1/topics/${topic}/messages/${m.seq}`}
                        className="font-mono text-xs font-medium"
                        title="Raw message on the mirror node"
                      >
                        #{m.seq}
                      </ExternalLink>
                      <Badge variant="spore" className="font-mono text-[11px]">
                        {KIND_LABEL[kind] ?? kind}
                      </Badge>
                      <time
                        className="ml-auto text-xs text-muted-foreground"
                        dateTime={consensusDate(m.consensusTimestamp).toISOString()}
                        title={`Consensus timestamp ${m.consensusTimestamp}`}
                      >
                        {relTime(consensusDate(m.consensusTimestamp))}
                      </time>
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-muted-foreground" title={m.raw}>
                      {summarize(m)}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
