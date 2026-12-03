import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { parseDailyBinary } from "../src/hyperliquid/markets.js";

const info = new InfoClient({ transport: new HttpTransport() });
const meta = await info.outcomeMeta();
const today = new Date().toISOString().slice(0, 10);
for (const o of meta.outcomes) {
  const m = parseDailyBinary(o);
  if (!m) continue;
  console.log(`${m.underlying} >= ${m.target} by ${m.expiry.toISOString()} yes=${m.yesCoin} no=${m.noCoin}${m.expiry.toISOString().startsWith(today) ? " (today)" : ""}`);
}
