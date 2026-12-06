// Registers Rhizo's identity: HOL registry broker listing (x402), then an HCS-11 profile carrying the
// broker's UAID and the account memo pointing at it.
//
// Usage: pnpm tsx --env-file=<file> scripts/register-identity.ts [--dry-run] [--network mainnet|testnet]
// Env: HEDERA_OPERATOR_ID + HEDERA_OPERATOR_KEY, or the API's HEDERA_MAINNET_ACCOUNT / HEDERA_TESTNET_ACCOUNT
// + AGENT_PRIVATE_KEY (ECDSA hex, optional 0x). Optional RHIZO_URL.
//
// Isolated from the API: @hashgraphonline/standards-sdk bundles its own @hashgraph/sdk, so only
// this script imports it (it is a devDependency and never reaches dist/).
import { createHash } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { AccountId, AccountUpdateTransaction, Client, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import {
  AIAgentCapability,
  AIAgentType,
  HCS11Client,
  RegistryBrokerClient,
  isPartialRegisterAgentResponse,
  isPendingRegisterAgentResponse,
  isSuccessRegisterAgentResponse,
} from "@hashgraphonline/standards-sdk";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const dryRun = flag("--dry-run");
/** A UAID the broker already returned: skips registration and only inscribes the profile. */
const knownUaid = option("--uaid");
const network = option("--network") ?? "mainnet";
if (network !== "mainnet" && network !== "testnet") throw new Error("--network must be mainnet or testnet");

const operatorId =
  process.env.HEDERA_OPERATOR_ID || (network === "mainnet" ? process.env.HEDERA_MAINNET_ACCOUNT : process.env.HEDERA_TESTNET_ACCOUNT);
const rawKey = (process.env.HEDERA_OPERATOR_KEY || process.env.AGENT_PRIVATE_KEY)?.replace(/^0x/, "");
if (!operatorId || !rawKey) {
  throw new Error(`set HEDERA_OPERATOR_ID + HEDERA_OPERATOR_KEY, or HEDERA_${network.toUpperCase()}_ACCOUNT + AGENT_PRIVATE_KEY`);
}
let operatorKey: PrivateKey;
try {
  operatorKey = PrivateKey.fromStringECDSA(rawKey);
} catch {
  // the key itself never goes into an error message
  throw new Error("the operator key is not an ECDSA hex key");
}
// The broker's signer parses with PrivateKey.fromString, which reads raw 32-byte hex as ED25519: DER keeps it ECDSA.
const operatorKeyDer = operatorKey.toStringDer();

const apiBase = (process.env.RHIZO_URL ?? "https://api.rhizo.reza.dev").replace(/\/$/, "");
const endpoint = `${apiBase}/v1`;
const mirror = network === "mainnet" ? "https://mainnet-public.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com";
const PORTAL = "https://hol.org/registry/billing";

const hcs11 = new HCS11Client({ network, auth: { operatorId, privateKey: operatorKeyDer }, keyType: "ecdsa", silent: true });
const profile = hcs11.createAIAgentProfile(
  "Rhizo",
  AIAgentType.AUTONOMOUS,
  [AIAgentCapability.TEXT_GENERATION, AIAgentCapability.IMAGE_GENERATION, AIAgentCapability.AUDIO_GENERATION, AIAgentCapability.API_INTEGRATION],
  "multi-model",
  {
    alias: "rhizo",
    bio: "Autonomous agent with its own Hedera account. Sells OpenAI-compatible inference (chat, images, speech), paid per request with x402 in USDC or HBAR.",
    properties: { endpoint, agentCard: `${apiBase}/.well-known/agent.json`, llms: `${apiBase}/llms.txt`, payment: "x402" },
  },
);

const registration = {
  profile: profile as unknown as Record<string, never>,
  registry: "hashgraph-online",
  communicationProtocol: "x402",
  endpoint,
  metadata: { hederaAccount: `hedera:${network}:${operatorId}`, provider: "rhizo", publicUrl: apiBase },
};

const client = (network === "mainnet" ? Client.forMainnet() : Client.forTestnet()).setOperator(AccountId.fromString(operatorId), operatorKey);

/**
 * Writes `content` as an HCS-1 file: its own topic (submit key = operator, no admin key, memo `<sha256>:zstd:base64`),
 * then `{o, c}` chunks of the base64 zstd payload, the first prefixed with its data URI. Returns the topic id.
 */
async function inscribeHcs1(content: string, mime = "application/json"): Promise<string> {
  const bytes = Buffer.from(content);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const data = `data:${mime};base64,${zstdCompressSync(bytes).toString("base64")}`;
  const created = await new TopicCreateTransaction().setSubmitKey(operatorKey.publicKey).setTopicMemo(`${sha}:zstd:base64`).execute(client);
  const topicId = (await created.getReceipt(client)).topicId!.toString();
  // A chunk message stays under the 1024-byte HCS limit with its JSON envelope.
  const size = 900;
  for (let o = 0; o * size < data.length; o++) {
    const msg = JSON.stringify({ o, c: data.slice(o * size, (o + 1) * size) });
    await (await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(msg).execute(client)).getReceipt(client);
  }
  return topicId;
}

async function accountMemo(): Promise<string> {
  const res = await fetch(`${mirror}/api/v1/accounts/${operatorId}`);
  if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${operatorId}`);
  return String(((await res.json()) as { memo?: unknown }).memo ?? "");
}

console.log(`network: ${network}\noperator: ${operatorId}\nendpoint: ${endpoint}`);
console.log("registry broker registration payload:");
console.log(JSON.stringify(registration, null, 2));

const memo = await accountMemo().catch((e: unknown) => {
  if (!dryRun) throw e;
  console.log(`account memo unavailable: ${e instanceof Error ? e.message : String(e)}`);
  return "";
});
const memoSet = memo.startsWith("hcs-11:");
console.log(memoSet ? `account memo already set (${memo}): no HCS-11 inscription` : "account memo not set: HCS-11 profile inscribed after registration");

const broker = new RegistryBrokerClient({ accountId: operatorId });
try {
  // Challenge signing is free; it only proves control of the account.
  await broker.authenticateWithLedgerCredentials({
    accountId: operatorId,
    network: `hedera:${network}`,
    hederaPrivateKey: operatorKeyDer,
    label: "rhizo",
  });
  const quote = await broker.getRegistrationQuote(registration);
  console.log("registration quote:", JSON.stringify(quote));
  if ((quote.shortfallCredits ?? 0) > 0) {
    console.log(
      [
        `account is ${quote.shortfallCredits} credits short (about ${quote.estimatedHbar ?? "?"} HBAR). To top up, either:`,
        `- RegistryBrokerClient.createHbarPurchaseIntent({ accountId: "${operatorId}", credits: ${quote.shortfallCredits} }), then sign its \`transaction\` bytes locally with the operator key and submit them to Hedera;`,
        `- or buy credits in the billing portal: ${PORTAL}`,
        "then rerun this script.",
      ].join("\n"),
    );
    if (!dryRun) process.exit(1);
  }
} catch (err) {
  if (!dryRun) throw err;
  console.log(`quote unavailable: ${err instanceof Error ? err.message : String(err)}`);
}

if (dryRun) {
  console.log("dry run: nothing registered, nothing inscribed, no memo update");
  process.exit(0);
}

let uaid: string | undefined = knownUaid;
const result = uaid ? undefined : await broker.registerAgent(registration);
if (!result) {
  console.log(`using the given UAID ${uaid}`);
} else if (isPendingRegisterAgentResponse(result) || isPartialRegisterAgentResponse(result)) {
  if (!result.attemptId) throw new Error(`registration ${result.status} without an attempt id: ${JSON.stringify(result)}`);
  console.log(`registration ${result.status} (attempt ${result.attemptId}); waiting`);
  const done = await broker.waitForRegistrationCompletion(result.attemptId, { throwOnFailure: true });
  if (done.status !== "completed") throw new Error(`registration ended ${done.status}: ${JSON.stringify(done)}`);
  uaid = done.uaid ?? result.uaid;
} else if (isSuccessRegisterAgentResponse(result)) {
  uaid = result.uaid;
} else {
  throw new Error(`registration failed: ${JSON.stringify(result)}`);
}
if (!uaid) throw new Error("the broker returned no UAID; nothing inscribed");
console.log(`registered, broker UAID: ${uaid}`);

if (memoSet) {
  console.log(`account memo already ${memo}; HCS-11 profile left as is`);
} else {
  const topic = await inscribeHcs1(JSON.stringify({ ...profile, uaid }));
  const memo = `hcs-11:hcs://1/${topic}`;
  await (await new AccountUpdateTransaction().setAccountId(operatorId).setAccountMemo(memo).execute(client)).getReceipt(client);
  console.log(`HCS-11 profile topic ${topic}, account memo ${memo}`);
}
client.close();
console.log(`\nSet AGENT_UAID=${uaid} on the API so /.well-known/agent.json publishes it.`);
process.exit(0);
