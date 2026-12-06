// Registers Rhizo in the ERC-8004 IdentityRegistry on Hedera testnet (no mainnet deployment exists).
// The agent URI is an inline data: URI of the registration file, rewritten once the agentId is known.
//
// Usage: pnpm tsx --env-file=<file> scripts/register-erc8004.ts [--dry-run]
// Env: AGENT_PRIVATE_KEY (ECDSA hex). Optional AGENT_UAID, RHIZO_URL, RHIZO_WEB_URL.
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e" as const;
const CHAIN_ID = 296;
const hederaTestnet = defineChain({
  id: CHAIN_ID,
  name: "Hedera testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } },
});
const abi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

const dryRun = process.argv.includes("--dry-run");
const rawKey = process.env.AGENT_PRIVATE_KEY?.replace(/^0x/, "");
if (!rawKey) throw new Error("set AGENT_PRIVATE_KEY");
const account = privateKeyToAccount(`0x${rawKey}`);
const api = (process.env.RHIZO_URL ?? "https://api.rhizo.reza.dev").replace(/\/$/, "");
const web = (process.env.RHIZO_WEB_URL ?? "https://rhizo.reza.dev").replace(/\/$/, "");
const uaid = process.env.AGENT_UAID;

function registrationUri(agentId?: bigint): string {
  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Rhizo",
    description:
      "Autonomous agent selling AI inference & compute over x402 on Hedera, full P&L public on HCS. Pays its upstream providers over x402 on Base.",
    image: `${web}/favicon.svg`,
    services: [
      { name: "web", endpoint: web },
      { name: "OpenAI", endpoint: `${api}/v1` },
      { name: "agentCard", endpoint: `${api}/.well-known/agent.json` },
      { name: "llms.txt", endpoint: `${api}/llms.txt` },
      ...(uaid ? [{ name: "HCS-14", endpoint: uaid }] : []),
    ],
    x402Support: true,
    active: true,
    registrations: agentId === undefined ? [] : [{ agentId: Number(agentId), agentRegistry: `eip155:${CHAIN_ID}:${REGISTRY}` }],
    supportedTrust: [],
  };
  return `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`;
}

const pub = createPublicClient({ chain: hederaTestnet, transport: http() });
const wallet = createWalletClient({ account, chain: hederaTestnet, transport: http() });
console.log(`registrant ${account.address}, registry ${REGISTRY} (chain ${CHAIN_ID})`);
const owned = await pub.readContract({ address: REGISTRY, abi, functionName: "balanceOf", args: [account.address] });
if (owned > 0n) throw new Error(`${account.address} already owns ${owned} agent(s) in the registry; nothing done`);
if (dryRun) {
  console.log(`dry run: would register ${registrationUri().length}-char data URI`);
  process.exit(0);
}

const registerTx = await wallet.writeContract({ address: REGISTRY, abi, functionName: "register", args: [registrationUri()] });
const receipt = await pub.waitForTransactionReceipt({ hash: registerTx });
const minted = parseEventLogs({ abi, logs: receipt.logs, eventName: "Transfer" }).find((l) => l.args.to.toLowerCase() === account.address.toLowerCase());
if (!minted) throw new Error(`register ${registerTx} minted no agent`);
const agentId = minted.args.tokenId;
console.log(`registered agentId ${agentId} (tx ${registerTx})`);

const setTx = await wallet.writeContract({ address: REGISTRY, abi, functionName: "setAgentURI", args: [agentId, registrationUri(agentId)] });
await pub.waitForTransactionReceipt({ hash: setTx });
console.log(`agent URI now lists its registration (tx ${setTx})`);
console.log(`https://hashscan.io/testnet/contract/${REGISTRY}  agentId ${agentId}`);
