/**
 * theme.js — presentation constants only.
 *
 * No agent behaviour lives here. The Investigator, Checker and Scribe run live
 * against the Anthropic API (server/agents.js), driven by agents/<name>/SKILL.md.
 * This file holds colours, agent labels, severity styling, and the exception-type
 * headings the UI puts on each break.
 */

export const THEME = {
  // Pear palette (altree-research/app/globals.css). Semantic hues are tuned to
  // sit alongside it rather than fight it: the accent is electric cyan, the
  // warning family is the peach, and surfaces are the warm neutrals.
  ink: "#000000",
  inkSoft: "#585858",
  paper: "#F5F4F2",   // --color-off-white
  panel: "#FFFFFF",
  line: "#E7E3D3",    // --color-beige
  steel: "#8A8A85",

  // accent — electric cyan. The pure token is unreadable as text on white,
  // so text uses a darkened cyan and fills use the light tint.
  cyan: "#00E5FF",
  blue: "#00707E",
  blueBg: "#CCFAFF",  // --color-electric-cyan-light

  green: "#1F7A5C",
  greenBg: "#E9F3EF",
  amber: "#8A5214",
  amberBg: "#FFDBB8", // --color-peach
  red: "#A32E27",
  redBg: "#F7E9E8",
  purple: "#5B4A8A",
  purpleBg: "#EFEDF7",
};

export const AGENTS = {
  matcher: { name: "Matcher", kind: "Deterministic code", color: THEME.blue, bg: THEME.blueBg, spec: "src/engine/README.md" },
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
