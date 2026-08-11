/**
 * reset-log.mjs — truncate data/known_issues.log back to its seeded state.
 *
 * The Scribe genuinely appends to that file, so repeated demo runs accumulate
 * KI entries. Run `npm run reset-log` between rehearsals to get a clean start.
 */
import fs from "node:fs";

const SEED = `# Known Issues Log — persistent agent memory
# Format: ISO-DATE | ID | STATUS | TITLE | DETAIL | SOURCE
2026-05-12T06:14:22Z | KI-014 | CONFIRMED | Correspondent narrates references with /BNF/ + truncated counterparty name | Frankfurt correspondent truncates counterparty names to 24 chars in :86: narrative. Matcher instructed to match on wire reference first, narrative second. | Learned from run 2026-05-12, confirmed by ops
2026-06-03T06:09:47Z | KI-019 | CONFIRMED | Coupon credits arrive with ISIN omitted from narrative | Income credits reference security by coupon rate and maturity only (e.g. COUPON 4.125 2029). Investigator maps to ISIN via security master lookup. | Learned from run 2026-06-03
2026-07-22T06:21:03Z | KI-021 | CONFIRMED | MT940 :61: sub-field 9 occasionally carries value date, not entry date | For same-day book transfers the correspondent populates sub-field 9 inconsistently. Timing-difference classification adjusted to tolerate +/-1 business day. | Learned from run 2026-07-22, confirmed by ops
`;

fs.writeFileSync("data/known_issues.log", SEED, "utf8");
console.log("data/known_issues.log reset to 3 seeded entries.");
