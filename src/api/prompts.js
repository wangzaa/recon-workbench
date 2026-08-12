/**
 * prompts.js — the task each agent is handed.
 *
 * These carry the case, not the conclusion: the rows the matcher grouped, what
 * the matcher computed, and what the agent is being asked to produce. How to
 * work the break lives in agents/<name>/SKILL.md, which the server uses as the
 * system prompt. Nothing here tells an agent what it will find.
 */

const money = (n) =>
  Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function caseFile(ex, rows) {
  const ledger = rows.ledger.filter((r) => ex.ledgerRows.includes(r.id));
  const stmt = rows.statement.filter((r) => ex.stmtRows.includes(r.id));

  return [
    `Break ${ex.id}`,
    `Matcher classification: ${ex.type}`,
    `Matcher note: ${ex.note}`,
    `Computed difference: USD ${money(ex.diff)}`,
    "",
    "Internal ledger entries in this group:",
    ledger.length
      ? ledger
          .map((r) => `  ${r.id} | booked ${r.date} | ref ${r.ref} | ${r.desc} | USD ${money(r.amt)}`)
          .join("\n")
      : "  (none — this break has no internal booking)",
    "",
    "Correspondent statement lines in this group:",
    stmt.length
      ? stmt
          .map((r) => `  ${r.id} | tag ${r.tag} | code ${r.code} | ref ${r.ref} | narrative "${r.narrative}" | USD ${money(r.amt)}`)
          .join("\n")
      : "  (none — this break has no statement line)",
  ].join("\n");
}

export function investigatorPrompt(ex, rows) {
  return `${caseFile(ex, rows)}

Investigate this break. Establish what actually happened, prove it with your tools, and propose a resolution. Then call submit_finding.`;
}

export function checkerPrompt(ex, rows, finding) {
  const evidence = (finding.evidence || [])
    .map((e) => `  - ${e.source}: ${e.detail}`)
    .join("\n");

  return `${caseFile(ex, rows)}

The Investigator has submitted the following for your four-eyes review. You did not see its working and you should not assume it is right.

Classification: ${finding.classification} (its stated confidence: ${finding.confidence})
Finding: ${finding.finding}
Proposed action: ${finding.proposed_action}
Evidence it cited:
${evidence || "  (none cited)"}

Review it against your rubric. Re-compute every figure yourself rather than accepting the Investigator's arithmetic, and check the proposed action against policy. Then call submit_verdict.`;
}

export function scribePrompt(ex, rows, humanDecision) {
  const pb = ex.pb || {};
  const checker = pb.checker || {};
  const pattern = pb.newPattern;

  return `${caseFile(ex, rows)}

Investigator headline: ${pb.headline}\nInvestigator key points:\n${(pb.keyPoints || []).map((k) => `  - ${k}`).join("\n") || "  (none)"}\nInvestigator detail: ${pb.finding}
Investigator proposed action: ${pb.proposed}
Checker verdict: ${checker.raw || "n/a"} — ${checker.note || "n/a"}${checker.clauses?.length ? ` (policy ${checker.clauses.join(", ")})` : ""}
Checker's own arithmetic re-check: ${checker.recheck || "n/a"}
Human decision on this break: ${humanDecision === "approved" ? "APPROVED" : "ESCALATED to nostro control"}

${
  pattern
    ? `The Investigator flagged a possibly new standing pattern: "${pattern.title}" — ${pattern.detail}\nIf the human approved this break and the pattern is genuinely new and repeatable, read the known-issues log for the next free KI identifier and write the rule with memory_write before you submit. If it is not new, or the human escalated rather than approved, do not write anything.`
    : "The Investigator flagged no new standing pattern for this break, so no memory write is expected. Do not invent one."
}

Write the resolution narrative for this break, then call submit_narrative.`;
}
