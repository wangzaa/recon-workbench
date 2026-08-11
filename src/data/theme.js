/**
 * theme.js — presentation constants only.
 *
 * No agent behaviour lives here. The Investigator, Checker and Scribe run live
 * against the Anthropic API (server/agents.js), driven by agents/<name>/SKILL.md.
 * This file holds colours, agent labels, severity styling, and the exception-type
 * headings the UI puts on each break.
 */

export const THEME = {
  ink: "#13253B",
  inkSoft: "#3E5470",
  paper: "#F7F9FB",
  panel: "#FFFFFF",
  line: "#DCE4EC",
  steel: "#8CA0B5",
  green: "#177A52",
  greenBg: "#E9F5EF",
  amber: "#B25E09",
  amberBg: "#FCF3E7",
  red: "#B3352E",
  redBg: "#FBEDEC",
  blue: "#1D5FA8",
  blueBg: "#EAF2FB",
  purple: "#6B4BA6",
  purpleBg: "#F1EDF9",
};

export const AGENTS = {
  matcher: { name: "Matcher", kind: "Deterministic code", color: THEME.blue, bg: THEME.blueBg, skill: "agents/matcher/SKILL.md" },
  investigator: { name: "Investigator", kind: "LLM agent · multi-step", color: THEME.amber, bg: THEME.amberBg, skill: "agents/investigator/SKILL.md" },
  checker: { name: "Checker", kind: "LLM agent · four-eyes", color: THEME.purple, bg: THEME.purpleBg, skill: "agents/checker/SKILL.md" },
  scribe: { name: "Scribe", kind: "LLM agent · drafting", color: THEME.green, bg: THEME.greenBg, skill: "agents/scribe/SKILL.md" },
};

export const SEVERITY = {
  AMOUNT_MISMATCH: { label: "Error", color: THEME.red, bg: THEME.redBg },
  LEDGER_ONLY: { label: "Timing", color: THEME.blue, bg: THEME.blueBg },
  DUPLICATE: { label: "Error", color: THEME.red, bg: THEME.redBg },
  CONSOLIDATION: { label: "Match logic", color: THEME.green, bg: THEME.greenBg },
  UNKNOWN_CODE: { label: "New pattern", color: THEME.purple, bg: THEME.purpleBg },
  STATEMENT_ONLY: { label: "Unexplained", color: THEME.amber, bg: THEME.amberBg },
};

/** Heading shown on an exception card, keyed by the matcher's exception type. */
export const EXCEPTION_TITLES = {
  AMOUNT_MISMATCH: "Amount mismatch",
  LEDGER_ONLY: "Ledger entry not on statement",
  DUPLICATE: "Duplicate debit on statement",
  CONSOLIDATION: "One statement line vs multiple ledger entries",
  UNKNOWN_CODE: "Unrecognised transaction code",
  STATEMENT_ONLY: "Statement line without ledger counterpart",
};

export function fmt(n) {
  return Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtSigned(n) {
  return (n < 0 ? "\u2212" : "") + fmt(n);
}
