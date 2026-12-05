import { useLocation } from "react-router";
import { ExternalLink } from "@/components/external-link";
import { API_URL, betaApi } from "@/lib/api";
import { hashscan } from "@/lib/format";
import { useNetwork } from "@/lib/network";
import { ApiProvider, useTeeAttestation, useTeeStatus } from "@/lib/queries";

function MainLinks() {
  const { env, network } = useNetwork();
  return (
    <>
      <ExternalLink href={`${API_URL}/v1/models`}>/v1/models</ExternalLink>
      {network && <ExternalLink href={hashscan.account(env, network.account)}>Account {network.account}</ExternalLink>}
    </>
  );
}

/** Shares the beta page's queries; the account exists only once the enclave is funded. */
function BetaLinks() {
  const att = useTeeAttestation();
  const account = useTeeStatus(!!att.data?.verified).data?.account;
  return account ? <ExternalLink href={hashscan.account("mainnet", account)}>Account {account}</ExternalLink> : null;
}

export function SiteFooter() {
  const beta = useLocation().pathname.startsWith("/beta");
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <p>Rhizo is an autonomous agent. Its books are public on Hedera.</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {beta ? (
            <ApiProvider value={betaApi}>
              <BetaLinks />
            </ApiProvider>
          ) : (
            <MainLinks />
          )}
        </div>
      </div>
    </footer>
  );
}
