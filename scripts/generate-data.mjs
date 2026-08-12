/**
 * generate-data.mjs — regenerate the synthetic demo data.
 *
 * Writes data/internal_ledger.xlsx (200 rows), data/statement_mt940.xlsx
 * (200 lines), and the three reference fixtures the Investigator's tools read
 * (payment instructions, gateway log, SWIFT archive) so that every reference in
 * the ledger resolves — a lookup only fails when the agent asks for something
 * that genuinely is not on file.
 *
 * Deterministic: seeded PRNG, so re-running produces byte-identical rows and
 * the demo tells the same story every time.
 *
 *   npm run generate-data
 *
 * Composition (200 / 200):
 *   195 clean matched pairs
 *   +  1 amount mismatch      (ledger 12,540.00 vs instructed 12,450.00)
 *   +  1 duplicate debit      (1 ledger instruction, 2 statement debits)
 *   +  1 ledger-only          (released after the correspondent cutoff)
 *   +  2 consolidation        (two part-payments, one statement debit)
 *   +  1 unknown code NSTD    (statement only: charges + commissions)
 */
import * as XLSX from "xlsx";
import fs from "node:fs";

/* ---------- deterministic PRNG (mulberry32) ---------- */
let seed = 0x5ec0ffee;
const rnd = () => {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const money = (lo, hi) => Math.round((lo + rnd() * (hi - lo)) * 100) / 100;

/* ---------- counterparty pool ---------- */
const FIRMS = [
  "Meridian Capital", "Ashford Trading", "Halvorsen AM", "Corvus Partners", "Pinebrook",
  "Tallis & Co", "Ridgeline Fund", "Beaumont", "Kestrel LP", "Marlowe", "Osprey Services",
  "Sable Point", "Foxglove", "Windmere", "Latchford", "Aldergate", "Brightwater",
  "Camborne Holdings", "Dunmore", "Ellery & Sons", "Fairhaven", "Glenlivet Partners",
  "Harrowgate", "Ivybridge", "Jessup Capital", "Kingsmere", "Lowenstein", "Montrose",
  "Northcliff", "Oakhurst", "Pemberton", "Quillon", "Redgrave", "Stanhope", "Thackeray",
  "Underhill", "Vasari", "Westmoreland", "Yardley", "Zenneck", "Arbor Vale", "Blythe",
  "Castellan", "Drummond", "Eastcote", "Fenwick", "Grantham", "Hollis", "Inverness",
  "Jardine", "Kelvedon", "Langport",
];
const DEBIT_PURPOSE = ["settlement", "margin call", "fee payment", "transfer", "invoice", "custody invoice", "margin return", "payroll funding"];
const CREDIT_PURPOSE = ["subscription", "redemption", "capital call", "escrow release", "interest", "fee rebate", "dividend", "coupon"];
const ABBREV = { settlement: "SETTLE", "margin call": "MRGN", "fee payment": "FEE", transfer: "TRF", invoice: "INV", "custody invoice": "CUSTODY INV", "margin return": "MRGN RTN", "payroll funding": "PAYROLL", subscription: "SUBSCR", redemption: "REDEMPT", "capital call": "CAP CALL", "escrow release": "ESCROW REL", interest: "INT", "fee rebate": "FEE REBATE", dividend: "DIV", coupon: "COUPON" };

const upper = (s) => s.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const DATE = "2026-08-10";

/* ---------- build ---------- */
const ledger = [];
const statement = [];
const instructions = {};
const gateway = {};
const swift = {};

let wire = 88231;   // outward wire sequence
let recv = 30117;   // incoming funds sequence
let li = 0, si = 0;
const lid = () => `L${String(++li).padStart(3, "0")}`;
const sid = () => `S${String(++si).padStart(3, "0")}`;

function registerWire(ref, absAmount, firm, purpose, opts = {}) {
  instructions[ref] = {
    reference: ref,
    instructed_amount: opts.instructedAmount ?? absAmount,
    direction: "debit",
    beneficiary: firm,
    purpose,
    authorised_by: pick(["j.okafor", "r.delacroix", "m.saito", "a.lindqvist"]),
    authorised_at: `2026-08-09T${String(9 + Math.floor(rnd() * 8)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}Z`,
    document_ref: `PI-2026-08-${ref.slice(-4)}`,
    ...(opts.instructionNote ? { note: opts.instructionNote } : {}),
  };
  const hh = opts.releaseHHMM ?? `${String(9 + Math.floor(rnd() * 7)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}`;
  gateway[ref] = {
    reference: ref,
    released_at_local: `${DATE}T${hh}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}`,
    channel: "SWIFT",
    status: "ACKNOWLEDGED",
    before_cutoff: opts.beforeCutoff ?? true,
    ...(opts.gatewayNote ? { note: opts.gatewayNote } : {}),
  };
  swift[ref] = [{
    message_type: "MT103",
    uetr: `b1f4e2a0-1c33-4b8e-9a51-${String(Object.keys(swift).length + 1).padStart(12, "0")}`,
    sent_at: `${DATE}T${hh}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}Z`,
    amount: opts.instructedAmount ?? absAmount,
    ...(opts.swiftNote ? { note: opts.swiftNote } : {}),
  }];
}

/** A clean pair: identical reference and amount on both sides. */
function cleanPair() {
  const firm = pick(FIRMS);
  const debit = rnd() < 0.55;
  if (debit) {
    const purpose = pick(DEBIT_PURPOSE);
    const ref = `WIR-${wire++}`;
    const amt = money(500, 150000);
    ledger.push([lid(), DATE, ref, `Outward wire - ${firm} ${purpose}`, -amt]);
    statement.push([sid(), ":61:", pick(["TRF", "DEB", "FEX"]), ref, `/BNF/${upper(firm + " " + (ABBREV[purpose] || purpose))}`.slice(0, 40), -amt]);
    registerWire(ref, amt, firm, purpose);
  } else {
    const purpose = pick(CREDIT_PURPOSE);
    const ref = `RCV-${recv++}`;
    const amt = money(500, 150000);
    ledger.push([lid(), DATE, ref, `Incoming funds - ${firm} ${purpose}`, amt]);
    statement.push([sid(), ":61:", pick(["CRD", "INT", "DIV"]), ref, `/ORD/${upper(firm + " " + (ABBREV[purpose] || purpose))}`.slice(0, 40), amt]);
  }
}

/* --- the five seeded issues, dropped in at fixed positions --- */
const SEEDED = {
  40: () => { // 1. amount mismatch — keyed 12,540.00 against an instruction of 12,450.00
    const ref = `WIR-${wire++}`;
    ledger.push([lid(), DATE, ref, "Outward wire - Corvus Partners fee payment", -12540.00]);
    statement.push([sid(), ":61:", "TRF", ref, "/BNF/CORVUS PTNRS FEE", -12450.00]);
    registerWire(ref, 12450.00, "Corvus Partners", "fee payment", {
      instructedAmount: 12450.00,
      instructionNote: "Single authorisation on file. No amendment or cancellation recorded.",
    });
  },
  80: () => { // 2. duplicate — one instruction, two identical statement debits
    const ref = `WIR-${wire++}`;
    ledger.push([lid(), DATE, ref, "Outward wire - Tallis & Co settlement", -8300.00]);
    statement.push([sid(), ":61:", "TRF", ref, "/BNF/TALLIS AND CO SETTLE", -8300.00]);
    statement.push([sid(), ":61:", "TRF", ref, "/BNF/TALLIS AND CO SETTLE", -8300.00]);
    registerWire(ref, 8300.00, "Tallis & Co", "settlement", {
      instructionNote: "One authorisation only. No duplicate or re-issued instruction on file.",
      swiftNote: "This is the only message transmitted for this reference. No repeat, no re-transmission, no cancellation-and-reissue.",
    });
  },
  120: () => { // 3. ledger-only — released after the correspondent's cutoff
    const ref = `WIR-${wire++}`;
    ledger.push([lid(), DATE, ref, "Outward wire - Beaumont settlement T+2", -27500.00]);
    registerWire(ref, 27500.00, "Beaumont", "settlement T+2", {
      releaseHHMM: "17:42",
      beforeCutoff: false,
      instructionNote: "Authorised late in the business day.",
      gatewayNote: "Released 42 minutes after the correspondent's 17:00 CET same-day cutoff.",
    });
  },
  160: () => { // 4. consolidation — two part-payments, one statement debit
    const refA = `WIR-${wire++}`, refB = `WIR-${wire++}`;
    ledger.push([lid(), DATE, refA, "Outward wire - Osprey invoice 4471 (part 1)", -2000.00]);
    ledger.push([lid(), DATE, refB, "Outward wire - Osprey invoice 4471 (part 2)", -3500.00]);
    statement.push([sid(), ":61:", "TRF", "OSPREY-4471", "/BNF/OSPREY INV 4471 CONS", -5500.00]);
    for (const [ref, amt] of [[refA, 2000.00], [refB, 3500.00]]) {
      registerWire(ref, amt, "Osprey Services Ltd", `invoice 4471 part payment`, {
        instructionNote: "Invoice 4471 total USD 5,500.00, authorised as two part-payments.",
      });
    }
  },
  190: () => { // 5. unknown code — statement only, charges + commissions consolidated
    statement.push([sid(), ":61:", "NSTD", "CHG-Q3-0811", "/CHGS+COMM CONS Q3 PERIOD/", -412.37]);
  },
};

// The loop walks positions until the ledger hits its target. Seeded positions
// fire exactly once each — including 190, the statement-only break, which adds
// no ledger row and so does not advance the ledger count.
const LEDGER_TARGET = 200;
for (let i = 0; li < LEDGER_TARGET; i++) {
  if (SEEDED[i]) SEEDED[i]();
  else cleanPair();
}

/* ---------- write ---------- */
const sheet = (header, rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, ...rows]), "Sheet1");
  return wb;
};
XLSX.writeFile(sheet(["Entry ID", "Booking Date", "Reference", "Description", "Amount USD"], ledger), "data/internal_ledger.xlsx");
XLSX.writeFile(sheet(["Line ID", "Tag", "Txn Code", "Reference", "Narrative", "Amount USD"], statement), "data/statement_mt940.xlsx");

const write = (name, obj) => fs.writeFileSync(`data/fixtures/${name}`, JSON.stringify(obj, null, 2) + "\n");
write("payment_instructions.json", {
  _comment: "Synthetic payment-instruction archive. Keyed by wire reference. The authorised amount is the source of truth for what the bank was instructed to pay.",
  ...instructions,
});
write("gateway_log.json", {
  _comment: "Synthetic payment-gateway release log. Local time is CET. The correspondent's same-day processing cutoff is 17:00 CET.",
  _cutoff: { correspondent_same_day_cutoff_local: "17:00", timezone: "CET", value_date_rule: "Instructions released after cutoff are processed on the next business day." },
  ...gateway,
});
write("swift_archive.json", {
  _comment: "Synthetic SWIFT message archive. One entry per wire reference, listing every MT103 actually transmitted for that reference. If the list has one entry, the bank instructed the payment exactly once.",
  ...swift,
});

console.log(`ledger rows      : ${ledger.length}`);
console.log(`statement lines  : ${statement.length}`);
console.log(`wire refs on file: ${Object.keys(instructions).length}`);
