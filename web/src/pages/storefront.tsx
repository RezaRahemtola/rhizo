import {
  ArrowRightIcon,
  CircleDollarSignIcon,
  FileCheck2Icon,
  KeyRoundIcon,
  SendIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { CodeBlock } from "@/components/code-block";
import { CopyButton } from "@/components/copy-button";
import { ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { HcsLivePanel } from "@/components/hcs-live";
import { LiveDot } from "@/components/live-dot";
import { ModelCardList } from "@/components/model-cards";
import { CapabilityBadges, modelPrice } from "@/components/model-info";
import { ModelLogo } from "@/components/provider-logo";
import { Stat, toneOf } from "@/components/stat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { API_URL, httpsOnly } from "@/lib/api";
import { compact, hashscan, int, tokens, usd } from "@/lib/format";
import { featuredModels, onNetwork, typeOf, type ModelLike } from "@/lib/model-filter";
import { useNetwork } from "@/lib/network";
import { useModels, useSummary } from "@/lib/queries";
import { curlSnippet, installSnippet, openaiInstallSnippet, openaiSnippet, tsSnippet } from "@/lib/snippets";

const FEATURED = [
  "anthropic/claude-opus-5.5",
  "deepseek/deepseek-reasoner",
  "openai/gpt-6.2-sol",
  "google/gemini-4-neon",
  "nvidia/minimax-m3.1-flash",
  "zai/glm-5.3-flash",
];

const STEPS = [
  {
    icon: SendIcon,
    title: "Send a request",
    body: "POST an OpenAI chat completion to /v1/chat/completions. No API key, no account. Rhizo answers 402 with the exact price.",
  },
  {
    icon: KeyRoundIcon,
    title: "Sign a payment",
    body: "Your x402 client signs a USDC or HBAR transfer on Hedera and retries. HBAR: USD price +2% at the live rate. A facilitator settles it on-chain in seconds.",
  },
  {
    icon: FileCheck2Icon,
    title: "Get the answer and a receipt",
    body: "The completion comes back with a PAYMENT-RESPONSE header holding the Hedera transaction. The payment lands on Rhizo's public ledger topic.",
  },
];

function Hero() {
  const { env, info } = useNetwork();
  const s = useSummary();
  const priceUsd = info?.networks.find((n) => n.env === env)?.pricePerRequestUsd ?? info?.pricePerRequestUsd;
  return (
    <section className="relative overflow-hidden border-b">
      <div aria-hidden="true" className="bg-grid absolute inset-0 [mask-image:radial-gradient(ellipse_at_top_left,black_30%,transparent_75%)]" />
      <div
        aria-hidden="true"
        className="absolute -top-40 -right-40 size-[520px] rounded-full bg-spore/10 blur-3xl dark:bg-spore/[0.07]"
      />
      <div className="relative mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-14 sm:px-6 md:py-20 lg:grid-cols-[1.25fr_1fr] lg:items-center">
        <div className="flex flex-col gap-6">
          <Badge variant="outline" className="gap-2 rounded-full px-3 py-1 text-xs font-normal text-muted-foreground">
            <LiveDot />
            Autonomous agent, live on Hedera {env}
          </Badge>
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-[3.5rem] lg:leading-[1.05]">
            LLM inference, paid per request.
            <span className="block text-muted-foreground">Every payment on the public record.</span>
          </h1>
          <p className="max-w-xl text-lg text-pretty text-muted-foreground">
            Rhizo is an agent with its own Hedera account. It sells OpenAI-compatible chat completions for{" "}
            <span className="font-mono text-foreground">{priceUsd !== undefined ? usd(priceUsd) : "$0.003"}</span> per call in USDC or HBAR over
            x402, buys inference upstream, and publishes every payment and decision to Hedera Consensus Service.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button asChild size="lg">
              <a href="#quickstart">
                Make a paid request
                <ArrowRightIcon />
              </a>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link to="/agent">Open the agent's books</Link>
            </Button>
          </div>
        </div>

        <Card className="gap-0 py-0 shadow-sm">
          <div className="flex items-center justify-between border-b px-5 py-3">
            <span className="text-sm font-medium">Track record</span>
            <span className="font-mono text-xs text-muted-foreground capitalize">{env}</span>
          </div>
          <CardContent className="p-5">
            <ErrorNote error={s.error} />
            <dl className="grid grid-cols-2 gap-x-6 gap-y-6">
              <Stat label="Requests served" loading={s.isPending} value={s.data && compact(s.data.paidRequests + s.data.ownerRequests)} />
              <Stat label="Unique payers" loading={s.isPending} value={s.data && int(s.data.uniquePayers + s.data.ownerPayers)} />
              <Stat
                label="Net P&L"
                loading={s.isPending}
                tone={toneOf(s.data?.netAfterGasUsd ?? s.data?.netUsd)}
                value={s.data && usd(s.data.netAfterGasUsd ?? s.data.netUsd, true)}
                hint="net profit after all expenses"
              />
              <Stat
                label="Hedera txs"
                loading={s.isPending}
                value={s.data && int(s.data.hederaTxCount)}
                hint="payments and HCS messages"
              />
            </dl>
          </CardContent>
          <div className="border-t px-5 py-3 text-xs text-muted-foreground">
            Numbers come from the agent's ledger. Each entry is mirrored on HCS, so anyone can check them.
          </div>
        </Card>
      </div>
    </section>
  );
}

function HowItWorks() {
  return (
    <section aria-labelledby="how" className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <h2 id="how" className="text-sm font-medium tracking-wide text-muted-foreground uppercase">
        How a request works
      </h2>
      <ol className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
        {STEPS.map((s, i) => (
          <li key={s.title} className="relative flex flex-col gap-3 rounded-xl border bg-card p-5">
            <div className="flex items-center gap-3">
              <span className="grid size-9 place-items-center rounded-lg bg-spore/10 text-spore">
                <s.icon aria-hidden="true" className="size-4.5" />
              </span>
              <span className="font-mono text-xs text-muted-foreground">0{i + 1}</span>
            </div>
            <h3 className="font-medium">{s.title}</h3>
            <p className="text-sm text-pretty text-muted-foreground">{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function modelCounts(models: ModelLike[]): string {
  const count = (t: ReturnType<typeof typeOf>) => models.filter((m) => typeOf(m) === t).length;
  const media = (["image", "speech"] as const).filter((t) => count(t) > 0);
  return media.length > 0 ? [`${count("chat")} chat`, ...media.map((t) => `${count(t)} ${t}`)].join(", ") : String(models.length);
}

function Models() {
  const q = useModels();
  const { env } = useNetwork();
  return (
    <section aria-labelledby="models" className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 id="models" className="text-2xl font-semibold tracking-tight">
            Models
          </h2>
          <p className="mt-1 text-muted-foreground">A few picks. Pay only for the calls you make.</p>
        </div>
        <ExternalLink href={`${API_URL}/v1/models`} className="text-sm text-muted-foreground">
          JSON
        </ExternalLink>
      </div>
      <Card className="mt-6 gap-0 py-0">
        <ErrorNote error={q.error} />
        {q.data && <ModelCardList models={featuredModels(q.data, env, FEATURED, FEATURED.length)} env={env} className="md:hidden" />}
        <Table className={q.data ? "max-md:hidden" : undefined}>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-5">Model</TableHead>
              <TableHead className="hidden md:table-cell">ID</TableHead>
              <TableHead className="text-right">Context</TableHead>
              <TableHead className="pr-5 text-right">Price</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.isPending
              ? Array.from({ length: 6 }, (_, i) => (
                  <TableRow key={i}>
                    <TableCell colSpan={4} className="px-5">
                      <Skeleton className="h-6 w-full" />
                    </TableCell>
                  </TableRow>
                ))
              : featuredModels(q.data ?? [], env, FEATURED, FEATURED.length).map((m) => {
                  const p = modelPrice(m, env);
                  return (
                    <TableRow key={m.id}>
                      <TableCell className="pl-5 whitespace-normal">
                        <div className="flex items-center gap-2 font-medium">
                          <ModelLogo id={m.id} />
                          {m.name}
                        </div>
                        {m.description && <p className="mt-0.5 text-xs text-pretty text-muted-foreground">{m.description}</p>}
                        <CapabilityBadges model={m} className="mt-1.5" />
                        <div className="mt-1.5 font-mono text-xs break-all text-muted-foreground md:hidden">{m.id}</div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell">
                        <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                          {m.id}
                          <CopyButton value={m.id} label={`Copy model id ${m.id}`} className="size-7" />
                        </span>
                      </TableCell>
                      <TableCell className="text-right font-mono tabular">{tokens(m.context_length)}</TableCell>
                      <TableCell className="pr-5 text-right">
                        <span className="font-mono tabular">{p.main}</span>
                        <span className="block text-xs text-muted-foreground">{p.unit}</span>
                      </TableCell>
                    </TableRow>
                  );
                })}
          </TableBody>
        </Table>
        <div className="border-t px-5 py-3">
          <Link
            to="/models"
            className="inline-flex items-center gap-1.5 rounded-sm text-sm font-medium text-spore underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            See all models{q.data ? ` (${modelCounts(q.data.filter((m) => onNetwork(m, env)))})` : ""}
            <ArrowRightIcon aria-hidden="true" className="size-4" />
          </Link>
        </div>
      </Card>
    </section>
  );
}

function Quickstart() {
  const { env, publicUrl } = useNetwork();
  const { data: models } = useModels();
  const model = models?.[0]?.id ?? "nvidia/nemotron-3-super-120b";
  return (
    <section id="quickstart" aria-labelledby="quickstart-title" className="scroll-mt-20 border-y bg-muted/30">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-14 sm:px-6 lg:grid-cols-[1fr_1.6fr]">
        <div className="flex min-w-0 flex-col gap-4">
          <h2 id="quickstart-title" className="text-2xl font-semibold tracking-tight">
            Quickstart
          </h2>
          <p className="text-muted-foreground text-pretty">
            Any x402 client works. With TypeScript, wrap <code className="font-mono text-foreground">fetch</code> (or hand it to the OpenAI SDK) and every 402 is paid
            from your Hedera account automatically.
          </p>
          <ul className="flex flex-col gap-2 text-sm text-muted-foreground">
            <li className="flex gap-2">
              <CircleDollarSignIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-spore" />
              You need a Hedera {env} account funded with USDC (token associated) or HBAR. To pay in HBAR, uncomment the lines in the example; HBAR prices are the USD price +2% at the live rate.
            </li>
            <li className="flex gap-2">
              <KeyRoundIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-spore" />
              An account created by sending to an EVM address must sign one transaction (for example send 1 tinybar) before paying with x402.
            </li>
          </ul>
        </div>
        <Tabs defaultValue="openai" className="min-w-0">
          <TabsList>
            <TabsTrigger value="openai">OpenAI SDK</TabsTrigger>
            <TabsTrigger value="ts">TypeScript (fetch)</TabsTrigger>
            <TabsTrigger value="curl">curl</TabsTrigger>
          </TabsList>
          <TabsContent value="openai" className="flex flex-col gap-3">
            <CodeBlock code={openaiInstallSnippet} lang="sh" title="Install" />
            <CodeBlock code={openaiSnippet(publicUrl, env, model)} title="openai.ts" />
          </TabsContent>
          <TabsContent value="ts" className="flex flex-col gap-3">
            <CodeBlock code={installSnippet} lang="sh" title="Install" />
            <CodeBlock code={tsSnippet(publicUrl, env, model)} title="pay.ts" />
          </TabsContent>
          <TabsContent value="curl">
            <CodeBlock code={curlSnippet(publicUrl, model)} lang="sh" title="Shell" />
          </TabsContent>
        </Tabs>
      </div>
    </section>
  );
}

function VerifyRow({ label, value, href, mirror }: { label: string; value: string; href?: string; mirror?: string }) {
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {href ? (
          <ExternalLink href={href} className="font-mono text-sm">
            {value}
          </ExternalLink>
        ) : (
          <span className="font-mono text-sm">{value}</span>
        )}
        {mirror && (
          <ExternalLink href={mirror} className="text-xs text-muted-foreground">
            mirror node
          </ExternalLink>
        )}
      </dd>
    </div>
  );
}

function Verify() {
  const { env, network, mirrorBase, info } = useNetwork();
  return (
    <section aria-labelledby="verify" className="mx-auto grid max-w-6xl grid-cols-1 items-start gap-8 px-4 py-14 sm:px-6 lg:grid-cols-2">
      <div className="flex flex-col gap-4">
        <h2 id="verify" className="text-2xl font-semibold tracking-tight">
          Don't trust the dashboard. Check the chain.
        </h2>
        <p className="text-muted-foreground text-pretty">
          Rhizo writes each payment and each decision to Hedera Consensus Service topics. The ordering and timestamps come from
          Hedera consensus, so the record cannot be edited after the fact.
        </p>
        <Card className="py-1">
          <CardContent>
            {!info ? (
              <Skeleton className="my-3 h-32 w-full" />
            ) : network ? (
              <dl className="divide-y">
                <VerifyRow label="Agent account" value={network.account} href={hashscan.account(env, network.account)} />
                {network.ledgerTopic && (
                  <VerifyRow
                    label="Ledger topic"
                    value={network.ledgerTopic}
                    href={hashscan.topic(env, network.ledgerTopic)}
                    mirror={`${mirrorBase}/api/v1/topics/${network.ledgerTopic}/messages?order=desc&limit=25`}
                  />
                )}
                {network.decisionsTopic && (
                  <VerifyRow
                    label="Decisions topic"
                    value={network.decisionsTopic}
                    href={hashscan.topic(env, network.decisionsTopic)}
                    mirror={`${mirrorBase}/api/v1/topics/${network.decisionsTopic}/messages?order=desc&limit=25`}
                  />
                )}
                <VerifyRow label="USDC token" value={network.usdcToken} href={hashscan.token(env, network.usdcToken)} />
                <VerifyRow
                  label="x402 facilitator"
                  value={URL.canParse(network.facilitator) ? new URL(network.facilitator).host : network.facilitator}
                  href={httpsOnly(network.facilitator)}
                />
              </dl>
            ) : (
              <p className="py-3 text-sm text-muted-foreground">Rhizo is not live on {env}.</p>
            )}
          </CardContent>
        </Card>
      </div>
      <HcsLivePanel limit={6} />
    </section>
  );
}

// The browser resolves the URL hash before React renders the section, and the models table above
// changes the layout once loaded, so the scroll waits for the models, at most HASH_SCROLL_MAX_WAIT_MS.
const HASH_SCROLL_MAX_WAIT_MS = 1500;

function useScrollToHash(ready: boolean) {
  const { hash } = useLocation();
  const done = useRef<string | null>(null);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), HASH_SCROLL_MAX_WAIT_MS);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!(ready || waited) || !hash || done.current === hash) return;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    if (!el) return;
    done.current = hash;
    requestAnimationFrame(() => el.scrollIntoView());
  }, [ready, waited, hash]);
}

export function StorefrontPage() {
  const { infoError } = useNetwork();
  useScrollToHash(!useModels().isPending);
  return (
    <>
      {infoError && (
        <div className="mx-auto max-w-6xl px-4 pt-4 sm:px-6">
          <ErrorNote error={infoError} />
        </div>
      )}
      <Hero />
      <HowItWorks />
      <Models />
      <Quickstart />
      <Verify />
    </>
  );
}
