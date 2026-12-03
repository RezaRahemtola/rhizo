import { ExternalLink } from "@/components/external-link";
import { API_URL } from "@/lib/api";
import { hashscan } from "@/lib/format";
import { useNetwork } from "@/lib/network";

export function SiteFooter() {
  const { env, network } = useNetwork();
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <p>Rhizo is an autonomous agent. Its books are public on Hedera.</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <ExternalLink href={`${API_URL}/llms.txt`}>llms.txt</ExternalLink>
          <ExternalLink href={`${API_URL}/v1/models`}>/v1/models</ExternalLink>
          {network && <ExternalLink href={hashscan.account(env, network.account)}>Account {network.account}</ExternalLink>}
        </div>
      </div>
    </footer>
  );
}
