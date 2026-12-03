import { AccountId, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import { hederaClient } from "../src/hcs/client.js";
import { USDC_ID } from "../src/gateway/x402.js";

const network = process.argv[2];
if (network !== "testnet" && network !== "mainnet") throw new Error("usage: associate-usdc.ts <testnet|mainnet> (AGENT_PRIVATE_KEY must control the HEDERA_<NETWORK>_ACCOUNT account)");
const NET = network.toUpperCase();
const account = process.env[`HEDERA_${NET}_ACCOUNT`];
const key = process.env.AGENT_PRIVATE_KEY;
if (!account || !key) throw new Error(`HEDERA_${NET}_ACCOUNT and AGENT_PRIVATE_KEY are required`);

const token = USDC_ID[network];
const mirror = `https://${network}.mirrornode.hedera.com`;
const res = await fetch(`${mirror}/api/v1/accounts/${account}/tokens?token.id=${token}`);
if (!res.ok) throw new Error(`mirror node returned ${res.status}`);
const { tokens } = (await res.json()) as { tokens: unknown[] };

if (tokens.length > 0) {
  console.log(`${account} is already associated with USDC ${token} on ${network}`);
} else {
  const client = hederaClient(network, account, key);
  try {
    const tx = await new TokenAssociateTransaction().setAccountId(AccountId.fromString(account)).setTokenIds([token]).execute(client);
    const receipt = await tx.getReceipt(client);
    console.log(`associated ${account} with USDC ${token} on ${network}: ${receipt.status.toString()}`);
  } catch (err) {
    if (!String(err).includes("TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT")) throw err;
    console.log(`${account} is already associated with USDC ${token} on ${network}`);
  }
  client.close();
}
