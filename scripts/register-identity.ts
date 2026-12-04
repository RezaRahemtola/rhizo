// Registers Rhizo's identity: HCS-11 profile + account memo, HCS-14 UAID, HOL registry broker listing.
//
// Usage: pnpm tsx scripts/register-identity.ts [--dry-run] [--network mainnet|testnet] [--auto-topup]
// Env: HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY (ECDSA hex, optional 0x), optional RHIZO_URL.
//
// Isolated from the API: @hashgraphonline/standards-sdk bundles its own @hashgraph/sdk, so only
// this script imports it (it is a devDependency and never reaches dist/).
import {
  AIAgentCapability,
  AIAgentType,
  HCS11Client,
  RegistryBrokerClient,
  isPartialRegisterAgentResponse,
  isPendingRegisterAgentResponse,
  isSuccessRegisterAgentResponse,
  createUaid,
} from "@hashgraphonline/standards-sdk";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const dryRun = flag("--dry-run");
const network = option("--network") ?? "mainnet";
if (network !== "mainnet" && network !== "testnet") throw new Error("--network must be mainnet or testnet");

const operatorId = process.env.HEDERA_OPERATOR_ID;
const rawKey = process.env.HEDERA_OPERATOR_KEY;
if (!operatorId || !rawKey) throw new Error("HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are required");
const operatorKey = rawKey.replace(/^0x/, "");

const apiBase = (process.env.RHIZO_URL ?? "https://api.rhizo.reza.dev").replace(/\/$/, "");
const endpoint = `${apiBase}/v1`;
const nativeId = `hedera:${network}:${operatorId}`;

const hcs11 = new HCS11Client({ network, auth: { operatorId, privateKey: operatorKey }, keyType: "ecdsa", silent: true });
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

const uaid = await createUaid(
  { registry: "hashgraph-online", name: "Rhizo", version: "1.0.0", protocol: "a2a", nativeId, skills: [0, 1, 2, 17] },
  { uid: "0", proto: "a2a", nativeId },
);

const registration = {
  profile: { ...profile, uaid } as unknown as Record<string, never>,
  registry: "hashgraph-online",
  communicationProtocol: "a2a",
  endpoint,
  metadata: { nativeId, provider: "rhizo", publicUrl: apiBase },
};

console.log(`network: ${network}\noperator: ${operatorId}\nUAID: ${uaid}`);
console.log("HCS-11 profile to inscribe (account memo gets hcs-11:hcs://1/<profile topic>):");
console.log(JSON.stringify(profile, null, 2));
console.log("registry broker registration payload:");
console.log(JSON.stringify(registration, null, 2));

const broker = new RegistryBrokerClient({ accountId: operatorId });
try {
  // Challenge signing is free; it only proves control of the account.
  await broker.authenticateWithLedgerCredentials({
    accountId: operatorId,
    network: `hedera:${network}`,
    hederaPrivateKey: operatorKey,
    label: "rhizo",
  });
  const quote = await broker.getRegistrationQuote(registration);
  console.log("registration quote:", JSON.stringify(quote));
  if (!dryRun && (quote.shortfallCredits ?? 0) > 0 && !flag("--auto-topup")) {
    throw new Error(
      `account is ${quote.shortfallCredits} credits short (about ${quote.estimatedHbar} HBAR); rerun with --auto-topup to buy them`,
    );
  }
} catch (err) {
  if (!dryRun) throw err;
  console.log(`quote unavailable: ${err instanceof Error ? err.message : String(err)}`);
}

if (dryRun) {
  console.log("dry run: nothing inscribed, no memo update, nothing registered");
  process.exit(0);
}

const inscribed = await hcs11.createAndInscribeProfile(profile, true);
if (!inscribed.success) throw new Error(`profile inscription failed: ${inscribed.error}`);
console.log(`HCS-11 profile topic ${inscribed.profileTopicId}, memo hcs-11:hcs://1/${inscribed.profileTopicId}`);

let published = uaid;
const result = await broker.registerAgent(registration, flag("--auto-topup") ? { autoTopUp: { accountId: operatorId, privateKey: operatorKey } } : undefined);
if (isSuccessRegisterAgentResponse(result)) {
  published = result.uaid ?? published;
  console.log(`registered, broker UAID: ${published}`);
} else if (isPendingRegisterAgentResponse(result) || isPartialRegisterAgentResponse(result)) {
  console.log(`registration ${result.status} (attempt ${result.attemptId}); waiting`);
  const done = await broker.waitForRegistrationCompletion(result.attemptId ?? "",{ throwOnFailure: true });
  console.log("registration finished:", JSON.stringify(done));
} else {
  console.log("registry result:", JSON.stringify(result));
}
console.log(`\nSet AGENT_UAID=${published} on the API so /.well-known/agent.json publishes it.`);
