import { ChainIcon } from "@/components/chain-icon";
import { ExternalLink } from "@/components/external-link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { shortId, usd } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useBaseBalance, useTreasury } from "@/lib/queries";

const AAVE_POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
const basescan = (addr: string) => `https://basescan.org/address/${addr}`;

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-mono text-lg tabular">{children}</dd>
    </div>
  );
}

/** Idle Base USDC parked in Aave v3; mainnet only, hidden while nothing is deposited. */
export function AaveCard() {
  const { env } = useNetwork();
  const q = useTreasury();
  const base = useBaseBalance(env);
  const aave = q.data?.state?.aave;
  const wallet = base.data?.address;
  if (env !== "mainnet" || q.isPending || !aave || (aave.principalUsd <= 0 && aave.valueUsd <= 0)) return null;
  const { flags } = aave;
  const status = flags.paused ? "paused" : flags.frozen ? "frozen" : !flags.active ? "inactive" : null;

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Aave v3 (Base)</CardTitle>
        <CardDescription>Idle USDC earning interest, withdrawn when the wallet runs low.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-medium">
              <ChainIcon chain="base" className="size-5" />
              USDC supplied
            </span>
            <ExternalLink href={basescan(wallet ?? AAVE_POOL)} className="font-mono text-xs text-muted-foreground">
              {shortId(wallet ?? AAVE_POOL, 6, 4)}
            </ExternalLink>
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-2">
            <Stat label="Principal">{usd(aave.principalUsd)}</Stat>
            <Stat label="Current value">{usd(aave.valueUsd)}</Stat>
            <Stat label="Earned">{usd(aave.earnedUsd, true)}</Stat>
            <Stat label="APR">{(aave.apr * 100).toFixed(2)}%</Stat>
          </dl>
          {status && <p className="mt-2 text-xs text-destructive">Reserve {status}: no new deposits.</p>}
        </div>
      </CardContent>
    </Card>
  );
}
