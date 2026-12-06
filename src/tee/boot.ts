import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import {
  AccountId,
  Client,
  PrivateKey,
  type PublicKey,
  TokenAssociateTransaction,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import { USDC_ID } from "../gateway/x402.js";
import { MAINNET_MIRROR } from "../treasury/mirror.js";
import { waitForAccount, type MirrorFn } from "./funding.js";
import { createIdentity, type TeeIdentity } from "./identity.js";
import { measurementOf, readSnpReport, reportData, type ExecFn } from "./report.js";
import { getTeeStatus, setTeeStatus, updateTeeStatus, type TeeStatus } from "./state.js";
import { installConsoleLevels, log } from "../log.js";

export type HederaOps = {
  associate: (tokenId: string) => Promise<void>;
  createTopic: (memo: string) => Promise<string>;
  submit: (topic: string, msg: string) => Promise<{ seq: number }>;
  close: () => void;
};

export type BootDeps = {
  mirror: MirrorFn;
  hedera: (account: string, privateKey: `0x${string}`) => HederaOps;
  exec?: ExecFn;
  /** Dry init of the main server (config, DB, module graph) without starting it; rejects with the reason it would fail. */
  preflight: () => Promise<void>;
  importMain: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  port?: number;
};

const USDC = USDC_ID.mainnet;
const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 120_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `fn` until it succeeds. Logged errors pass through `redact`, so they never carry the private key. */
async function retry<T>(label: string, fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, redact: (s: string) => string): Promise<T> {
  let delay = BACKOFF_START_MS;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[tee] ${label} failed, retrying in ${delay / 1000}s: ${redact(msg).slice(0, 300)}`);
      await sleep(delay);
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
    }
  }
}

/** Serves /api/tee on loopback until the main server takes over the port; every other path is 503. */
function startWaitServer(port: number, redact: (s: string) => string): Promise<Server> {
  const server = createServer((req, res) => {
    const status = getTeeStatus();
    if (req.method === "GET" && req.url?.split("?")[0] === "/api/tee" && status) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status));
      return;
    }
    res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "starting", status: status?.status }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", (err) => log.error(`[tee] wait server error: ${redact(err.message)}`));
      resolve(server);
    });
  });
}

/** "failed" set by a crash guard is sticky: boot progress after it must not hide the error. */
function advance(status: "starting" | "running"): Partial<TeeStatus> {
  return getTeeStatus()?.status === "failed" ? {} : { status };
}

let removeGuards: (() => void) | undefined;

/**
 * Keeps the process alive on uncaught errors: Node's default exit powers the VM off and loses the key
 * and the funds. Errors are logged redacted; before "running" they also mark the boot failed.
 * Must never call process.exit. Replaces guards installed by an earlier boot.
 */
export function installCrashGuards(redact: (s: string) => string): void {
  removeGuards?.();
  const onError = (kind: string) => (err: unknown) => {
    const msg = redact(err instanceof Error ? (err.stack ?? err.message) : String(err));
    log.error(`[tee] ${kind}: ${msg.slice(0, 2000)}`);
    const status = getTeeStatus();
    if (status && status.status !== "running") updateTeeStatus({ status: "failed", error: msg.slice(0, 300) });
  };
  const onException = onError("uncaught exception");
  const onRejection = onError("unhandled rejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  removeGuards = () => {
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
    removeGuards = undefined;
  };
}

export function removeCrashGuards(): void {
  removeGuards?.();
}

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

/**
 * Never rejects: a failure after the identity exists sets status "failed" and leaves a wait server up
 * when the port allows, because exiting powers the VM off. Resolves to the server still listening, if any.
 */
export async function boot(deps: BootDeps): Promise<Server | undefined> {
  const sleep = deps.sleep ?? defaultSleep;
  const { identity, privateKey } = createIdentity();
  const createdAtMs = Date.now();
  const keyHex = privateKey.slice(2).toLowerCase();
  const redact = (s: string) => s.replace(new RegExp(`(0x)?${keyHex}`, "gi"), "[redacted]");
  installCrashGuards(redact);

  const data = reportData(identity.evmAddress);
  const owner = process.env.ALEPH_CREDITS_OWNER;
  setTeeStatus({
    status: "starting",
    identity,
    reportDataHex: data.toString("hex"),
    ...(owner && /^0x[0-9a-fA-F]{40}$/.test(owner) ? { alephOwner: owner } : {}),
  });

  const port = deps.port ?? Number(process.env.PORT ?? 3000);
  let waitServer: Server | undefined;
  try {
    waitServer = await startWaitServer(port, redact);
    await deps.preflight().catch((err: unknown) => {
      throw new Error(`preflight: ${err instanceof Error ? err.message : String(err)}`);
    });
    await attest(data, deps.exec, sleep, redact);
    await handover(deps, { identity, privateKey, createdAtMs, port, sleep, redact }, waitServer);
    return undefined;
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : String(err)).slice(0, 300);
    log.error(`[tee] boot failed: ${msg}`);
    updateTeeStatus({ status: "failed", error: msg });
    if (waitServer?.listening) return waitServer;
    try {
      return await startWaitServer(port, redact);
    } catch (listenErr) {
      log.error(`[tee] wait server unavailable: ${redact(listenErr instanceof Error ? listenErr.message : String(listenErr))}`);
      return undefined;
    }
  }
}

const NO_ATTESTATION = "no attestation";

/**
 * Retries the SNP report until it exists: funding an address no report binds would be unverifiable.
 * Status is "failed" with a NO_ATTESTATION error meanwhile, then "awaiting_funding" unless a crash guard failed the boot.
 */
async function attest(data: Buffer, exec: ExecFn | undefined, sleep: (ms: number) => Promise<void>, redact: (s: string) => string): Promise<void> {
  let delay = BACKOFF_START_MS;
  for (;;) {
    const snp = await readSnpReport(data, exec);
    if ("reportHex" in snp) {
      const s = getTeeStatus()!;
      const crashed = s.status === "failed" && !s.error?.startsWith(NO_ATTESTATION);
      updateTeeStatus({
        reportHex: snp.reportHex,
        measurement: measurementOf(snp.reportHex),
        ...(crashed ? {} : { status: "awaiting_funding", error: undefined }),
      });
      return;
    }
    const error = `${NO_ATTESTATION}: ${redact(snp.error)}`.slice(0, 300);
    log.error(`[tee] ${error}; retrying in ${delay / 1000}s`);
    updateTeeStatus({ status: "failed", error });
    await sleep(delay);
    delay = Math.min(delay * 2, BACKOFF_MAX_MS);
  }
}

async function handover(
  deps: BootDeps,
  ctx: { identity: TeeIdentity; privateKey: `0x${string}`; createdAtMs: number; port: number; sleep: (ms: number) => Promise<void>; redact: (s: string) => string },
  waitServer: Server,
): Promise<void> {
  const { identity, privateKey, createdAtMs, port, sleep, redact } = ctx;
  log.info(`[tee] ${identity.evmAddress} awaiting funding; /api/tee on port ${port}`);

  const account = await waitForAccount(identity.evmAddress, { mirror: deps.mirror, sleep });
  updateTeeStatus({ account, ...advance("starting") });
  log.info(`[tee] alias resolved to ${account}`);

  const ops = deps.hedera(account, privateKey);
  await retry(
    "USDC association",
    async () => {
      const res = await deps.mirror(`/api/v1/accounts/${account}/tokens?token.id=${USDC}`);
      if (!res.ok) throw new Error(`mirror returned ${res.status} for token list`);
      const body = (await res.json()) as { tokens?: { token_id?: string }[] };
      if (!body.tokens?.some((t) => t.token_id === USDC)) await ops.associate(USDC);
    },
    sleep,
    redact,
  );
  const ledger = await retry("ledger topic", () => ops.createTopic("rhizo-tee ledger"), sleep, redact);
  const decisions = await retry("decisions topic", () => ops.createTopic("rhizo-tee decisions"), sleep, redact);
  updateTeeStatus({ topics: { ledger, decisions } });

  const status = getTeeStatus()!;
  const genesis = JSON.stringify({
    type: "tee_genesis",
    v: 1,
    evm: identity.evmAddress,
    account,
    measurement: status.measurement ?? null,
    reportData: status.reportDataHex,
    report: status.reportHex ? Buffer.from(status.reportHex, "hex").toString("base64") : null,
  });
  const { seq } = await retry("genesis", () => ops.submit(decisions, genesis), sleep, redact);
  updateTeeStatus({ genesis: { topic: decisions, seq } });
  log.info(`[tee] genesis at ${decisions} seq ${seq}`);
  ops.close();

  process.env.AGENT_PRIVATE_KEY = privateKey;
  process.env.HEDERA_MAINNET_ACCOUNT = account;
  process.env.HCS_MAINNET_LEDGER_TOPIC = ledger;
  process.env.HCS_MAINNET_DECISIONS_TOPIC = decisions;
  process.env.TEE_MODE = "true";
  process.env.TEE_WALLET_CREATED_AT = String(createdAtMs);
  // The key is funded now: a failed start is retried forever, and the wait server reports the error between attempts.
  const failedBeforeStart = getTeeStatus()?.status === "failed";
  let server: Server | undefined = waitServer;
  await retry(
    "main server start",
    async () => {
      if (server) await closeServer(server);
      server = undefined;
      try {
        await deps.importMain();
      } catch (err) {
        updateTeeStatus({ error: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) });
        server = await startWaitServer(port, redact).catch((listenErr: unknown) => {
          log.error(`[tee] wait server unavailable: ${redact(listenErr instanceof Error ? listenErr.message : String(listenErr))}`);
          return undefined;
        });
        throw err;
      }
    },
    sleep,
    redact,
  );
  // A "failed" set by a crash guard during a start attempt is a leftover of that attempt: the successful start clears it.
  // One set before the first attempt stays.
  updateTeeStatus(failedBeforeStart ? {} : { status: "running", error: undefined });
}

/**
 * The books' topics carry no admin key, so nobody (the enclave included) can update or delete them;
 * only the enclave key can submit. The SDK sets the operator as auto-renew account, which HIP-1021
 * allows without an admin key.
 */
export function topicCreateTx(memo: string, submitKey: PublicKey): TopicCreateTransaction {
  return new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(submitKey);
}

function mainnetOps(account: string, privateKey: `0x${string}`): HederaOps {
  const key = PrivateKey.fromStringECDSA(privateKey.slice(2));
  const accountId = AccountId.fromString(account);
  const client = Client.forMainnet().setOperator(accountId, key);
  return {
    associate: async (tokenId) => {
      const res = await new TokenAssociateTransaction().setAccountId(accountId).setTokenIds([tokenId]).execute(client);
      try {
        await res.getReceipt(client);
      } catch (err) {
        if (!String(err).includes("TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT")) throw err;
      }
    },
    createTopic: async (memo) => {
      const res = await topicCreateTx(memo, key.publicKey).execute(client);
      const receipt = await res.getReceipt(client);
      if (!receipt.topicId) throw new Error("topic create receipt has no topic id");
      return receipt.topicId.toString();
    },
    submit: async (topic, msg) => {
      const responses = await new TopicMessageSubmitTransaction().setTopicId(topic).setMessage(msg).executeAll(client);
      const receipts = [];
      for (const r of responses) receipts.push(await r.getReceipt(client));
      return { seq: Number(receipts[0]!.topicSequenceNumber) };
    },
    close: () => client.close(),
  };
}

const mainnetMirror: MirrorFn = (path) =>
  fetch(`${MAINNET_MIRROR}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installConsoleLevels();
  const server = await boot({
    mirror: mainnetMirror,
    hedera: mainnetOps,
    preflight: async () => (await import("../main.js")).preflight(process.env),
    importMain: async () => (await import("../main.js")).start(process.env),
  });
  // Exiting powers the VM off, so a failed boot without a listening server still stays alive.
  if (getTeeStatus()?.status === "failed" && !server) setInterval(() => {}, 3_600_000);
}
