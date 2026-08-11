/**
 * tools.js — the tool backends the agents actually call.
 *
 * These are REAL tool executions: Claude decides which tool to call and with
 * what arguments, this module runs the lookup, and the result goes back into
 * the model's context. The data behind them is synthetic (data/fixtures/*.json)
 * because there is no real correspondent bank on the other end — but the call
 * itself is not scripted, and a wrong reference genuinely returns "not found".
 *
 * memory_read / memory_write operate on data/known_issues.log, the real file
 * the Known Issues page renders. Scribe's memory_write appends to it on disk.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "data", "fixtures");
const KNOWN_ISSUES = path.join(ROOT, "data", "known_issues.log");

const load = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));

/* ---------- tool definitions (sent to the API verbatim) ---------- */

export const INVESTIGATOR_TOOLS = [
  {
    name: "payment_instruction_archive",
    description:
      "Retrieve the authorised payment instruction on file for a wire reference. Returns the amount the bank was actually instructed to pay, who authorised it, when, and the archive document reference. Call this whenever you need to establish what the correct amount should have been, or whether an instruction exists at all. The instructed amount here is the authoritative record — it outranks both the ledger and the statement.",
    input_schema: {
      type: "object",
      properties: { reference: { type: "string", description: "Wire reference, e.g. WIR-88233" } },
      required: ["reference"],
    },
  },
  {
    name: "payment_gateway_log",
    description:
      "Retrieve the payment gateway release record for a wire reference: when the instruction was actually released to the correspondent, through which channel, and whether that was before or after the correspondent's same-day processing cutoff. Call this when an item appears on one side only and you need to test whether timing explains it.",
    input_schema: {
      type: "object",
      properties: { reference: { type: "string", description: "Wire reference, e.g. WIR-88237" } },
      required: ["reference"],
    },
  },
  {
    name: "swift_archive",
    description:
      "List every SWIFT message the bank transmitted for a given wire reference, with UETRs and timestamps. Call this to establish how many times a payment was actually instructed — decisive when the statement shows more debits than the ledger shows instructions.",
    input_schema: {
      type: "object",
      properties: { reference: { type: "string", description: "Wire reference, e.g. WIR-88235" } },
      required: ["reference"],
    },
  },
  {
    name: "fee_schedule_lookup",
    description:
      "Retrieve the correspondent's contractual fee schedule for a period, itemised by fee type with amounts and the basis of each charge. Call this when a statement line looks like a charge, commission, or fee and you need to test whether the amount is contractually justified and what its components are.",
    input_schema: {
      type: "object",
      properties: { period: { type: "string", description: "Billing period, e.g. 'Q3 2026'. Omit for the current period." } },
      required: [],
    },
  },
  {
    name: "calculator",
    description:
      "Evaluate an arithmetic expression exactly. Use this for EVERY figure you state — sums, differences, and component checks. Never do arithmetic in your head; a number you did not compute with this tool is not evidence.",
    input_schema: {
      type: "object",
      properties: { expression: { type: "string", description: "Arithmetic expression, e.g. '341.12 + 71.25'" } },
      required: ["expression"],
    },
  },
  {
    name: "memory_read",
    description:
      "Read the persistent known-issues log — standing rules learned on previous reconciliation runs and confirmed by operations. Call this early on every exception: a standing rule may already explain the break, and if one does you must cite its KI reference.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Optional case-insensitive filter, e.g. 'cutoff' or 'NSTD'. Omit to read every entry." } },
      required: [],
    },
  },
];

export const CHECKER_TOOLS = [
  INVESTIGATOR_TOOLS.find((t) => t.name === "calculator"),
  INVESTIGATOR_TOOLS.find((t) => t.name === "memory_read"),
  {
    name: "policy_lookup",
    description:
      "Retrieve the nostro reconciliation control policy — the clauses governing escalation thresholds, write-offs, new standing rules, and unexplained activity. Call this on every proposal to test whether the proposed action is one the agent is permitted to take without a human.",
    input_schema: {
      type: "object",
      properties: { topic: { type: "string", description: "Optional filter, e.g. 'recovery' or 'write-off'. Omit for all clauses." } },
      required: [],
    },
  },
];

export const SCRIBE_TOOLS = [
  // Scribe gets the calculator so it can re-verify the figures it writes into a
  // narrative, rather than caveating that it could not.
  INVESTIGATOR_TOOLS.find((t) => t.name === "calculator"),
  INVESTIGATOR_TOOLS.find((t) => t.name === "memory_read"),
  {
    name: "memory_write",
    description:
      "Append a new standing rule to the persistent known-issues log. This writes to disk and is visible on every future run. Only call this for a break where a human has already approved the resolution AND the pattern is new, repeatable, and worth recognising automatically next time. Status must be PENDING-OPS-SIGNOFF — you are recording the rule, not activating it.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Next free KI identifier, e.g. KI-022. Read the log first to find it." },
        title: { type: "string", description: "One-line statement of the pattern." },
        detail: { type: "string", description: "What a future run should do when it sees this pattern, and why." },
        source: { type: "string", description: "Where the rule came from, e.g. 'Learned from run 2026-08-11, break BRK-5'." },
      },
      required: ["id", "title", "detail", "source"],
    },
  },
];

/* ---------- execution ---------- */

const notFound = (what, key) => ({ found: false, error: `No ${what} on file for '${key}'.` });

function calculate(expression) {
  if (!/^[0-9+\-*/(). ]+$/.test(expression)) {
    return { error: "Expression rejected: only digits, + - * / ( ) . and spaces are permitted." };
  }
  try {
    // eslint-disable-next-line no-new-func
    const value = Function(`"use strict"; return (${expression});`)();
    if (typeof value !== "number" || !Number.isFinite(value)) return { error: "Expression did not evaluate to a finite number." };
    return { expression, result: value, rounded_2dp: Number(value.toFixed(2)) };
  } catch {
    return { error: "Expression could not be evaluated." };
  }
}

export function readKnownIssues(query) {
  const raw = fs.readFileSync(KNOWN_ISSUES, "utf8");
  const entries = raw
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"))
    .map((l) => {
      const [date, id, status, title, detail, source] = l.split("|").map((s) => s.trim());
      return { date, id, status, title, detail, source };
    });
  const q = (query || "").trim().toLowerCase();
  const matched = q ? entries.filter((e) => JSON.stringify(e).toLowerCase().includes(q)) : entries;
  return { entry_count: matched.length, entries: matched };
}

function writeKnownIssue({ id, title, detail, source }) {
  const existing = readKnownIssues().entries;
  if (existing.some((e) => e.id === id)) {
    return { written: false, error: `${id} already exists in the log. Read the log and choose the next free identifier.` };
  }
  const line = `${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} | ${id} | PENDING-OPS-SIGNOFF | ${title} | ${detail} | ${source}`;
  fs.appendFileSync(KNOWN_ISSUES, line + "\n", "utf8");
  return { written: true, id, status: "PENDING-OPS-SIGNOFF", line, note: "Appended to data/known_issues.log. Visible on the Known Issues page and on every future run." };
}

/**
 * Run one tool call. Returns a JSON-serialisable result, never throws —
 * a failed lookup is data the model should reason about, not a crash.
 */
export function runTool(name, input) {
  try {
    switch (name) {
      case "payment_instruction_archive": {
        const ref = String(input.reference || "").trim().toUpperCase();
        return load("payment_instructions.json")[ref] || notFound("authorised payment instruction", ref);
      }
      case "payment_gateway_log": {
        const ref = String(input.reference || "").trim().toUpperCase();
        const log = load("gateway_log.json");
        const entry = log[ref];
        return entry ? { ...entry, cutoff_policy: log._cutoff } : { ...notFound("gateway release record", ref), cutoff_policy: log._cutoff };
      }
      case "swift_archive": {
        const ref = String(input.reference || "").trim().toUpperCase();
        const msgs = load("swift_archive.json")[ref];
        return msgs ? { reference: ref, message_count: msgs.length, messages: msgs } : notFound("SWIFT message", ref);
      }
      case "fee_schedule_lookup": {
        const sched = load("fee_schedule.json");
        if (input.period && !String(input.period).toLowerCase().includes(sched.period.toLowerCase())) {
          return { ...notFound("fee schedule", input.period), available_periods: [sched.period] };
        }
        return sched;
      }
      case "calculator":
        return calculate(String(input.expression || ""));
      case "memory_read":
        return readKnownIssues(input.query);
      case "policy_lookup": {
        const policy = load("policy.json");
        const t = (input.topic || "").trim().toLowerCase();
        const clauses = t ? policy.clauses.filter((c) => JSON.stringify(c).toLowerCase().includes(t)) : policy.clauses;
        return { clause_count: clauses.length, clauses };
      }
      case "memory_write":
        return writeKnownIssue(input);
      default:
        return { error: `Unknown tool '${name}'.` };
    }
  } catch (err) {
    return { error: `Tool '${name}' failed: ${err.message}` };
  }
}
