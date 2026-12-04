import { AccountId, Client, PrivateKey, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import type { Config, Env } from "../config.js";

export function hederaClient(network: Env, account: string, agentKey: string): Client {
  const client = network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(AccountId.fromString(account), agentPrivateKey(agentKey));
  return client;
}

export function agentPrivateKey(agentKey: string): PrivateKey {
  return PrivateKey.fromStringECDSA(agentKey.replace(/^0x/, ""));
}

// One client per network, created on first use. The topic decides the network.
export function createHederaSubmit(cfg: Config): { submit: (topic: string, msg: string) => Promise<{ seq: number; txId: string }>; close: () => void } {
  const clients = new Map<Env, Client>();
  const envOf = new Map<string, Env>();
  for (const env of ["testnet", "mainnet"] as const) {
    const t = cfg.hcs[env];
    if (t) {
      envOf.set(t.ledgerTopic, env);
      envOf.set(t.decisionsTopic, env);
    }
  }
  const submit = async (topic: string, msg: string) => {
    const env = envOf.get(topic);
    if (!env) throw new Error(`unknown topic ${topic}`);
    const account = cfg.hedera[env]?.account;
    if (!account) throw new Error(`no hedera account for ${env}`);
    let client = clients.get(env);
    if (!client) {
      client = hederaClient(env, account, cfg.agentKey);
      clients.set(env, client);
    }
    const res = await new TopicMessageSubmitTransaction().setTopicId(topic).setMessage(msg).execute(client);
    const receipt = await res.getReceipt(client);
    return { seq: Number(receipt.topicSequenceNumber), txId: res.transactionId.toString() };
  };
  return { submit, close: () => clients.forEach((c) => c.close()) };
}
