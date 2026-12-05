import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon, LandmarkIcon, SearchIcon, UserIcon } from "lucide-react";
import { useState, type ComponentType, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { AlephMark, AlephWordmark } from "@/components/aleph-logo";
import { CodeBlock } from "@/components/code-block";
import { ExternalLink } from "@/components/external-link";
import { LiveDot } from "@/components/live-dot";
import { Stat } from "@/components/stat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { hashscan, int, usd } from "@/lib/format";
import { NetworkProvider, useNetwork } from "@/lib/network";
import { useApi } from "@/lib/queries";
import {
  alephCliSnippet,
  computeCurlSnippet,
  computeEnvSnippet,
  computeOutputSnippet,
  computeTsSnippet,
  installSnippet,
} from "@/lib/snippets";
import { cn } from "@/lib/utils";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CHECK_INPUT_ID = "check-address";

/** Requested usd → amount charged: usd + max(5%, $0.003); HBAR adds 2% at the live rate. */
const PRICE_ROWS = [
  { usd: "$0.10", pay: "$0.105", hbar: "$0.1071" },
  { usd: "$1", pay: "$1.05", hbar: "$1.071" },
  { usd: "$5", pay: "$5.25", hbar: "$5.355" },
];

/** Official Aleph Cloud console and docs pages, checked to load. */
const ALEPH_LINKS = [
  { label: "Console", href: "https://app.aleph.cloud/console/computing/instance/new" },
  { label: "CLI", href: "https://docs.aleph.cloud/devhub/sdks-and-tools/aleph-cli/" },
  { label: "Credits", href: "https://docs.aleph.cloud/devhub/compute-resources/payment-models/credits/" },
  { label: "Pricing", href: "https://docs.aleph.cloud/devhub/sdks-and-tools/aleph-cli/commands/pricing" },
];

const codeCls = "font-mono text-foreground";
// Fixed height so the tab list can wrap on narrow screens.
const TAB_CLS = "h-8 flex-none";

function SectionTitle({ id, children }: { id: string; children: string }) {
  return (
    <h2 id={id} className="text-2xl font-semibold tracking-tight">
      {children}
    </h2>
  );
}

function X402Link() {
  return (
    <ExternalLink href="https://x402.org" className="text-foreground" title="An open standard for paying over HTTP with stablecoins: HTTP 402, sign, retry">
      x402
    </ExternalLink>
  );
}

function FlowNode({ icon: Icon, label, aleph }: { icon: ComponentType<{ className?: string }>; label: string; aleph?: boolean }) {
  return (
    <div className="flex shrink-0 flex-col items-center gap-1.5">
      <span className={cn("grid size-9 place-items-center rounded-lg", aleph ? "bg-muted text-foreground" : "bg-spore/10 text-spore")}>
        <Icon className="size-4.5" />
      </span>
      <span className="text-xs font-medium whitespace-nowrap">{label}</span>
    </div>
  );
}

function FlowArrow({ label }: { label: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center gap-0.5 pb-5">
      <span className="text-center font-mono text-[11px] leading-tight text-muted-foreground">{label}</span>
      <span className="flex w-full items-center text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        <ArrowRightIcon aria-hidden="true" className="-ml-1 size-3.5 shrink-0" />
      </span>
    </div>
  );
}

function Flow() {
  return (
    <figure aria-label="Payment flow: you pay Rhizo in USDC or HBAR via x402, Rhizo puts credits on your EVM address" className="flex items-center gap-2 rounded-xl border bg-card px-4 py-3">
      <FlowNode icon={UserIcon} label="You" />
      <FlowArrow label="USDC/HBAR via x402" />
      <FlowNode icon={LandmarkIcon} label="Rhizo" />
      <FlowArrow label="credits" />
      <FlowNode icon={AlephMark} label="Your EVM address" aleph />
    </figure>
  );
}

function Intro() {
  const { network } = useNetwork();
  const topic = network?.ledgerTopic;
  return (
    <div className="flex flex-col gap-10">
      <section aria-labelledby="what" className="flex flex-col gap-3">
        <SectionTitle id="what">What are Aleph credits?</SectionTitle>
        <p className="text-pretty text-muted-foreground">
          Aleph Cloud runs VPS and confidential VMs (V-PROGRAMs, running in a TEE), paid by the hour in USD-denominated credits. When an address
          runs out, its VMs stop.
        </p>
      </section>
      <section aria-labelledby="how" className="flex flex-col gap-4">
        <SectionTitle id="how">How buying through Rhizo works</SectionTitle>
        <Flow />
        <ul className="flex list-disc flex-col gap-2 pl-5 text-pretty text-muted-foreground marker:text-spore">
          <li>
            You pay Rhizo in USDC or HBAR on Hedera with <X402Link /> (pay-per-request over HTTP); no account, no API key.
          </li>
          <li>The credits land on the EVM address you give, within a few minutes.</li>
          {topic && (
            <li>
              Every sale is booked on the{" "}
              <ExternalLink href={hashscan.topic("mainnet", topic)} className="text-foreground">
                HCS ledger topic
              </ExternalLink>
              .
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}

function runwayDays(days: number): string {
  return days < 10 ? days.toFixed(1) : int(Math.round(days));
}

function Checker() {
  const a = useApi();
  const [params, setParams] = useSearchParams();
  const address = params.get("address") ?? "";
  const [draft, setDraft] = useState(address);
  const [invalid, setInvalid] = useState(false);
  const valid = ADDRESS_RE.test(address);
  const q = useQuery({
    queryKey: [a.base, "compute-balance", address],
    queryFn: () => a.computeBalance(address),
    enabled: valid,
    refetchInterval: 60_000,
    retry: false,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = draft.trim();
    setInvalid(!ADDRESS_RE.test(v));
    if (ADDRESS_RE.test(v)) setParams({ address: v }, { replace: true });
  };

  const d = valid ? q.data : undefined;
  const loading = valid && q.isPending;
  const placeholder = <span className="text-muted-foreground/60">—</span>;
  return (
    <Card aria-labelledby="check" className="scroll-mt-20 gap-0 py-0 shadow-sm">
      <div className="border-b px-5 py-3">
        <h2 id="check" className="text-sm font-medium">
          Check an address
        </h2>
      </div>
      <CardContent className="flex flex-col gap-5 p-5">
        <form onSubmit={submit} className="flex gap-2">
          <label className="relative min-w-0 flex-1">
            <span className="sr-only">EVM address</span>
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              id={CHECK_INPUT_ID}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="0x…"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={invalid || undefined}
              className="h-9 w-full rounded-md border bg-background pr-3 pl-9 font-mono text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 aria-invalid:border-destructive"
            />
          </label>
          <Button type="submit">Check</Button>
        </form>
        {invalid && (
          <p role="alert" className="-mt-2 text-sm text-destructive">
            Enter a 0x address with 40 hex characters (mixed case must match the checksum).
          </p>
        )}
        {valid && q.error ? (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            Could not read the balance: {q.error.message}
          </p>
        ) : (
          <dl className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Stat label="Credits" loading={loading} value={d ? usd(d.usd) : placeholder} hint={d ? `${int(d.credits)} credits` : "in USD"} />
            <Stat
              label="Cost per day"
              loading={loading}
              value={d ? usd(d.costPerHourUsd * 24) : placeholder}
              hint={d ? `${usd(d.costPerHourUsd)}/hour` : "of running VMs"}
            />
            <Stat
              label="Runway"
              loading={loading}
              tone={d?.runwayDays != null && d.runwayDays < 3 ? "negative" : "neutral"}
              value={d ? (d.runwayDays === null ? "—" : runwayDays(d.runwayDays)) : placeholder}
              hint={d?.runwayDays === null ? "nothing running" : "days until credits run out"}
            />
          </dl>
        )}
        <p className="text-xs text-muted-foreground">
          Read from Aleph via <code className="font-mono">GET /compute/balance</code>. Free, no payment.
        </p>
      </CardContent>
    </Card>
  );
}

function Price() {
  return (
    <section aria-labelledby="price" className="flex flex-col gap-4">
      <SectionTitle id="price">Price</SectionTitle>
      <p className="text-pretty text-muted-foreground">
        The credits' USD value + 5% (minimum <span className={codeCls}>$0.003</span>); min <span className={codeCls}>$0.005</span>, max{" "}
        <span className={codeCls}>$5</span> of credits per purchase. You are charged only if the purchase succeeds.
      </p>
      <Card className="gap-0 py-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-5">Credits</TableHead>
              <TableHead className="text-right">In USDC</TableHead>
              <TableHead className="pr-5 text-right">≈ in HBAR (+2%)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {PRICE_ROWS.map((r) => (
              <TableRow key={r.usd}>
                <TableCell className="pl-5 font-mono tabular">{r.usd}</TableCell>
                <TableCell className="text-right font-mono tabular">{r.pay}</TableCell>
                <TableCell className="pr-5 text-right font-mono tabular">{r.hbar}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </section>
  );
}

const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Use an EVM address",
    body: (
      <>
        A Hedera account's{" "}
        <ExternalLink href="https://docs.hedera.com/learn/core-concepts/keys" className="text-foreground">
          ECDSA key
        </ExternalLink>{" "}
        is also an Ethereum key: its EVM address can own Aleph VMs, and <code className={codeCls}>aleph account import</code> takes the same
        private key. ED25519 keys can't sign on Aleph. Any EVM wallet works too.
      </>
    ),
  },
  {
    title: "Top it up here",
    body: "Check the address above and buy credits from your agent below. Double-check it: Aleph transfers are irreversible.",
  },
  {
    title: "Create the VM",
    body: (
      <>
        In the console (New instance) or with <code className={codeCls}>aleph instance create</code>. Instances, confidential VMs and V-PROGRAMs are
        paid in credits.
      </>
    ),
  },
];

function RunOnAleph() {
  return (
    <section aria-labelledby="run-title" className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-14 sm:px-6 lg:grid-cols-[1fr_1.6fr]">
      <div className="flex min-w-0 flex-col gap-5">
        <SectionTitle id="run-title">Run a VM on Aleph Cloud</SectionTitle>
        <ol className="flex flex-col gap-4">
          {STEPS.map((step, i) => (
            <li key={step.title} className="flex gap-3">
              <span className="grid size-7 shrink-0 place-items-center rounded-md bg-spore/10 font-mono text-xs text-spore">{i + 1}</span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">{step.title}</span>
                <span className="text-sm text-pretty text-muted-foreground">{step.body}</span>
              </div>
            </li>
          ))}
        </ol>
        <ul aria-label="Aleph Cloud docs" className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-muted-foreground">
          {ALEPH_LINKS.map((l) => (
            <li key={l.href}>
              <ExternalLink href={l.href}>{l.label}</ExternalLink>
            </li>
          ))}
        </ul>
      </div>
      <CodeBlock code={alephCliSnippet} lang="sh" title="Aleph CLI" className="min-w-0 self-start" />
    </section>
  );
}

function TopUp({ address }: { address: string | null }) {
  const { publicUrl } = useNetwork();
  return (
    <section id="top-up" aria-labelledby="top-up-title" className="scroll-mt-20 border-y bg-muted/30">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-14 sm:px-6 lg:grid-cols-[1fr_1.6fr]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionTitle id="top-up-title">Top up from your agent</SectionTitle>
          <p className="text-pretty text-muted-foreground">
            Check the runway, and below a threshold POST <code className={codeCls}>/compute/credits</code>. Same client setup as the{" "}
            <Link to="/#quickstart" className="text-foreground underline-offset-4 hover:underline">
              inference quickstart
            </Link>
            , with a Hedera mainnet account funded with USDC (token associated) or HBAR.
          </p>
          <CodeBlock code={computeEnvSnippet} lang="sh" title="Environment" />
        </div>
        <Tabs defaultValue="ts" className="min-w-0">
          <TabsList className="h-auto max-w-full flex-wrap justify-start">
            <TabsTrigger value="ts" className={TAB_CLS}>TypeScript (USDC)</TabsTrigger>
            <TabsTrigger value="hbar" className={TAB_CLS}>TypeScript (HBAR)</TabsTrigger>
            <TabsTrigger value="curl" className={TAB_CLS}>curl (get the 402 quote)</TabsTrigger>
          </TabsList>
          <TabsContent value="ts" className="flex flex-col gap-3">
            <CodeBlock code={installSnippet} lang="sh" title="Install" />
            <CodeBlock code={computeTsSnippet(publicUrl, "usdc")} title="top-up.ts" />
            <CodeBlock code={computeOutputSnippet} lang="sh" title="Expected output (success)" />
          </TabsContent>
          <TabsContent value="hbar" className="flex flex-col gap-3">
            <CodeBlock code={installSnippet} lang="sh" title="Install" />
            <CodeBlock code={computeTsSnippet(publicUrl, "hbar")} title="top-up-hbar.ts" />
            <CodeBlock code={computeOutputSnippet} lang="sh" title="Expected output (success)" />
          </TabsContent>
          <TabsContent value="curl">
            <CodeBlock code={computeCurlSnippet(publicUrl, address)} lang="sh" title="Shell" />
          </TabsContent>
        </Tabs>
      </div>
    </section>
  );
}

function focusChecker() {
  const input = document.getElementById(CHECK_INPUT_ID);
  input?.scrollIntoView({ behavior: "smooth", block: "center" });
  input?.focus({ preventScroll: true });
}

function Hero() {
  return (
    <section className="relative overflow-hidden border-b">
      <div aria-hidden="true" className="bg-grid absolute inset-0 [mask-image:radial-gradient(ellipse_at_top_left,black_30%,transparent_75%)]" />
      <div className="relative mx-auto flex max-w-6xl flex-col gap-5 px-4 py-10 sm:px-6 md:py-14">
        <Badge variant="outline" className="gap-2 rounded-full px-3 py-1 text-xs font-normal text-muted-foreground">
          <LiveDot />
          Hedera mainnet
        </Badge>
        <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
          Compute
          <span className="block text-muted-foreground">VPS credits, paid on Hedera</span>
        </h1>
        <p className="max-w-2xl text-lg text-pretty text-muted-foreground">
          Let your agent keep its own VMs alive: pay in USDC or HBAR over x402, no account, card or other tokens needed.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button size="lg" onClick={focusChecker}>
            Check your address
          </Button>
          <Button asChild size="lg" variant="outline">
            <a href="#top-up">Top up from your agent</a>
          </Button>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          Powered by
          <AlephWordmark className="h-5 w-auto text-foreground" />
        </div>
      </div>
    </section>
  );
}

function ComputeContent() {
  const [params] = useSearchParams();
  const checked = params.get("address") ?? "";
  return (
    <>
      <Hero />
      <div className="mx-auto grid max-w-6xl grid-cols-1 items-start gap-10 px-4 py-14 sm:px-6 lg:grid-cols-[1.2fr_1fr]">
        <Intro />
        <div className="flex min-w-0 flex-col gap-10">
          <Checker />
          <Price />
        </div>
      </div>
      <RunOnAleph />
      <TopUp address={ADDRESS_RE.test(checked) ? checked : null} />
    </>
  );
}

export function ComputePage() {
  return (
    <NetworkProvider fixedEnv="mainnet">
      <ComputeContent />
    </NetworkProvider>
  );
}
