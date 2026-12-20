/**
 * Site traffic's one operation: the read the service runs on its cadence. Internal and read-only:
 * it reads Cloudflare's analytics with the API token BoxPilot keeps for the tunnel and writes
 * nothing anywhere. Owner only, since the answer maps every domain on the account.
 */
import { defineOperation } from "./registry.mjs";

const minutes = (count) => count * 60_000;

export function siteTrafficOperations() {
  return [
    defineOperation({
      id: "traffic.collect", title: "Read the sites' traffic", risk: "low", readOnly: true, internal: true, minimumRole: "owner", timeoutMs: minutes(9),
      parameters: { fields: { backfillDays: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 1 && value <= 364 ? null : "must be a whole number of days between 1 and 364") } } },
      run: (parameters, { runUnit }) => runUnit.runTask("traffic.collect", { backfillDays: parameters.backfillDays ?? 35 }, { timeoutMs: minutes(8) }),
    }),
  ];
}
