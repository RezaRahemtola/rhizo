import { ChainIcon } from "@/components/chain-icon";
import { ErrorNote } from "@/components/empty-state";
import { ExternalLink } from "@/components/external-link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { hashscan, shortId } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { useAccountBalance, useBaseBalance } from "@/lib/queries";

const fmtHbar = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const fmtEth = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const fmtUsdc = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });

export function BalancesCard() {
  const { env, network } = useNetwork();
  const q = useAccountBalance();
  const base = useBaseBalance(env);
  const usdc = q.data?.tokens.find((t) => t.tokenId === network?.usdcToken);

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle>Balances</CardTitle>
        <CardDescription>Wallets the agent controls, one key across chains.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorNote error={q.error} />
        <div className="rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-medium">
              <ChainIcon chain="hedera" className="size-5" />
              Hedera {env}
            </span>
            {network && (
              <ExternalLink href={hashscan.account(env, network.account)} className="font-mono text-xs text-muted-foreground">
                {network.account}
              </ExternalLink>
            )}
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-2">
            <div>
              <dt className="text-xs text-muted-foreground">USDC</dt>
              <dd className="font-mono text-lg tabular">
                {q.isPending ? <Skeleton className="h-7 w-16" /> : fmtUsdc.format((usdc?.atomic ?? 0) / 1e6)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">HBAR</dt>
              <dd className="font-mono text-lg tabular">{q.isPending ? <Skeleton className="h-7 w-16" /> : fmtHbar.format(q.data?.hbar ?? 0)}</dd>
            </div>
          </dl>
        </div>
        {env === "mainnet" && (
          <div className="rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-sm font-medium">
                <ChainIcon chain="base" className="size-5" />
                Base
              </span>
              {base.data && (
                <ExternalLink href={base.data.explorerUrl} className="font-mono text-xs text-muted-foreground">
                  {shortId(base.data.address, 6, 4)}
                </ExternalLink>
              )}
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-2">
              <div>
                <dt className="text-xs text-muted-foreground">USDC</dt>
                <dd className="font-mono text-lg tabular">
                  {base.isPending ? <Skeleton className="h-7 w-16" /> : base.data?.usdc != null ? fmtUsdc.format(Number(base.data.usdc)) : "n/a"}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">ETH</dt>
                <dd className="font-mono text-lg tabular">
                  {base.isPending ? <Skeleton className="h-7 w-16" /> : base.data?.eth != null ? fmtEth.format(Number(base.data.eth)) : "n/a"}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
