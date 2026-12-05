export const DEFAULT_SCHEDULER = "https://scheduler.api.aleph.cloud";
/** Port of the attest-agent inside the guest; the CRN maps a random host port to it. */
const GUEST_PORT = "8443";

export interface Target {
  host: string;
  port: number;
}

/**
 * Where the V-PROGRAM answers right now: scheduler allocation → CRN executions list →
 * host_ipv4 + the host port mapped to 8443. Untrusted hint: attestation decides trust.
 */
export async function locate(
  itemHash: string,
  opts: { scheduler?: string; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Target> {
  const f = opts.fetch ?? fetch;
  const scheduler = opts.scheduler ?? DEFAULT_SCHEDULER;
  const alloc = await f(`${scheduler}/api/v0/allocation/${itemHash}`, { signal: opts.signal });
  if (!alloc.ok) throw new Error(`${itemHash} is not allocated to any node (${alloc.status})`);
  const nodeUrl = ((await alloc.json()) as { node?: { url?: string } })?.node?.url;
  if (!nodeUrl) throw new Error(`${itemHash} allocation names no node`);

  const list = await f(new URL("/v2/about/executions/list", nodeUrl).href, { signal: opts.signal });
  if (!list.ok) throw new Error(`${nodeUrl} executions list returned ${list.status}`);
  const executions = (await list.json()) as Record<
    string,
    { networking?: { host_ipv4?: string; mapped_ports?: Record<string, { host?: number }> } } | undefined
  >;
  const net = executions[itemHash]?.networking;
  const port = net?.mapped_ports?.[GUEST_PORT]?.host;
  if (!net?.host_ipv4 || typeof port !== "number") {
    throw new Error(`${nodeUrl} lists no mapped port ${GUEST_PORT} for ${itemHash}`);
  }
  return { host: net.host_ipv4, port };
}
