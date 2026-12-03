import { TopicCreateTransaction } from "@hiero-ledger/sdk";
import { agentPrivateKey, hederaClient } from "../src/hcs/client.js";

const network = process.argv[2];
if (network !== "testnet" && network !== "mainnet") throw new Error("usage: create-topics.ts <testnet|mainnet>");
const NET = network.toUpperCase();
const account = process.env[`HEDERA_${NET}_ACCOUNT`];
const key = process.env.AGENT_PRIVATE_KEY;
if (!account || !key) throw new Error(`HEDERA_${NET}_ACCOUNT and AGENT_PRIVATE_KEY are required`);

const client = hederaClient(network, account, key);
const submitKey = agentPrivateKey(key).publicKey;

async function create(memo: string): Promise<string> {
  const res = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(submitKey).execute(client);
  const receipt = await res.getReceipt(client);
  return receipt.topicId!.toString();
}

const ledger = await create("rhizo ledger");
const decisions = await create("rhizo decisions");
console.log(`HCS_${NET}_LEDGER_TOPIC=${ledger}`);
console.log(`HCS_${NET}_DECISIONS_TOPIC=${decisions}`);
client.close();
