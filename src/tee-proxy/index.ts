import { locate, DEFAULT_SCHEDULER } from "./locate.js";
import { corsOriginsFromEnv, createTeeProxy, type Attestation } from "./server.js";
import { tcbFloorFromEnv } from "./floor.js";
import { provenanceFromEnv, type Provenance } from "./provenance.js";
import type { TcbFloor } from "@libertai/confidential-inference";
import { DEFAULT_ALEPH_API, expectedMeasurements, verifyEnclave } from "./verify.js";
import { installConsoleLevels, log } from "../log.js";

installConsoleLevels();

const itemHash = process.env.TEE_VPROGRAM_HASH?.trim();
if (!itemHash || !/^[0-9a-f]{64}$/.test(itemHash)) {
  log.error("TEE_VPROGRAM_HASH must be the 64-hex item hash of the V-PROGRAM");
  process.exit(1);
}
let tcbFloor: TcbFloor;
try {
  tcbFloor = tcbFloorFromEnv(process.env.TEE_TCB_FLOOR);
} catch (e) {
  log.error((e as Error).message);
  process.exit(1);
}
let provenance: Provenance;
try {
  provenance = provenanceFromEnv(process.env);
} catch (e) {
  log.error((e as Error).message);
  process.exit(1);
}
const port = Number(process.env.PORT ?? 3000);
const alephApi = process.env.ALEPH_API_URL ?? DEFAULT_ALEPH_API;
const scheduler = process.env.ALEPH_SCHEDULER_URL ?? DEFAULT_SCHEDULER;

// The message is immutable under its hash, so its measurements are read once.
let measurements: Promise<string[]> | undefined;

async function attest(): Promise<Attestation> {
  measurements ??= expectedMeasurements(itemHash!, alephApi).catch((e) => {
    measurements = undefined;
    throw e;
  });
  const [expected, target] = await Promise.all([measurements, locate(itemHash!, { scheduler })]);
  const proof = await verifyEnclave(target, expected, { tcbFloor });
  return { itemHash: itemHash!, ...target, ...proof };
}

const corsOrigins = corsOriginsFromEnv(process.env.CORS_ORIGINS);
const proxy = createTeeProxy({
  itemHash,
  tcbFloor,
  provenance,
  attest,
  corsOrigins,
  log: (m) => log.info(`[tee-proxy] ${m}`),
});
proxy.server.listen(port, () =>
  log.info(`[tee-proxy] listening on :${port} for ${itemHash}, TCB floor ${JSON.stringify(tcbFloor)}, CORS ${corsOrigins.join(",")}`),
);
void proxy.verifyNow();

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => void proxy.close().finally(() => process.exit(0)));
}
