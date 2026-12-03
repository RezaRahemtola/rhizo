import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { parseDailyBinary } from "../src/hyperliquid/markets.js";

const info = new InfoClient({ transport: new HttpTransport() });
const meta = await info.outcomeMeta();
const now = Date.now();
for (const o of meta.outcomes) {
  const m = parseDailyBinary(o);
  if (!m) continue;
  console.log(`${m.underlying} >= ${m.target} by ${m.expiry.toISOString()} yes=${m.yesCoin} no=${m.noCoin}${m.expiry.getTime() - now <= 24 * 3600_000 ? " (within 24h)" : ""}`);
}
