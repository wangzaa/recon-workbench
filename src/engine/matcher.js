/**
 * matcher.js — deterministic reconciliation engine
 * ------------------------------------------------
 * This is real, auditable code — NOT an LLM. See agents/matcher/SKILL.md.
 * It runs the passes in order and raises typed exception groups for
 * everything it cannot resolve by rule. It never guesses and never resolves.
 *
 * Inputs:  ledger rows   { id, date, ref, desc, amt }
 *          statement rows{ id, tag, code, ref, narrative, amt }
 *          knownCodes    Set of recognised transaction codes
 * Output:  { matched: [...], exceptions: [...] , trace: [...] }
 */

const KNOWN_CODES = new Set(["TRF", "CRD", "DEB", "FEX", "INT", "DIV", "CHG"]);

const tokens = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4);

const eq = (a, b) => Math.abs(a - b) < 0.005;

/** subset-sum over unmatched ledger rows (max combo size 4) */
function findConsolidation(target, rows) {
  const n = rows.length;
  const results = [];
  const rec = (start, combo, sum) => {
    if (combo.length >= 2 && eq(sum, target.amt)) {
      results.push([...combo]);
      return;
    }
    if (combo.length >= 4 || start >= n) return;
    for (let i = start; i < n; i++) {
      rec(i + 1, [...combo, rows[i]], sum + rows[i].amt);
    }
  };
  rec(0, [], 0);
  // require a shared narrative token between statement line and every ledger row
  const tTok = new Set(tokens(target.narrative + " " + target.ref));
  return results.find((combo) =>
    combo.every((r) => tokens(r.desc + " " + r.ref).some((tok) => tTok.has(tok)))
  );
}

export function runMatcher(ledger, statement, knownCodes = KNOWN_CODES) {
  const trace = [];
  const matched = [];
  const exceptions = [];
  const usedL = new Set();
  const usedS = new Set();

  trace.push(`Loaded ${ledger.length} ledger entries, ${statement.length} statement lines.`);

  /* ---- Pass 1: exact match on reference + signed amount ---- */
  for (const l of ledger) {
    const cand = statement.find(
      (s) => !usedS.has(s.id) && s.ref === l.ref && eq(s.amt, l.amt)
    );
    if (cand) {
      // duplicate guard: if a second identical statement line exists, defer to pass 2
      const dupes = statement.filter(
        (s) => s.ref === l.ref && eq(s.amt, l.amt)
      );
      if (dupes.length > 1) continue;
      usedL.add(l.id);
      usedS.add(cand.id);
      matched.push({ pass: 1, ledger: l.id, stmt: cand.id, ref: l.ref, amt: l.amt });
    }
  }
  trace.push(`Pass 1 (exact ref+amount): ${matched.length} pairs matched.`);

  /* ---- Pass 2: duplicate detection ---- */
  const remS = () => statement.filter((s) => !usedS.has(s.id));
  const remL = () => ledger.filter((l) => !usedL.has(l.id));

  const byRefAmt = {};
  for (const s of remS()) {
    const k = s.ref + "|" + s.amt.toFixed(2);
    (byRefAmt[k] = byRefAmt[k] || []).push(s);
  }
  for (const [k, group] of Object.entries(byRefAmt)) {
    if (group.length > 1) {
      const l = remL().find((x) => x.ref === group[0].ref && eq(x.amt, group[0].amt));
      if (l) {
        usedL.add(l.id);
        group.forEach((s) => usedS.add(s.id));
        exceptions.push({
          type: "DUPLICATE",
          ledgerRows: [l.id],
          stmtRows: group.map((s) => s.id),
          diff: group.slice(1).reduce((a, s) => a + s.amt, 0),
          note: `${group.length} identical statement debits (${k.split("|")[0]}) against a single ledger instruction.`,
        });
      }
    }
  }
  trace.push(`Pass 2 (duplicates): ${exceptions.filter((e) => e.type === "DUPLICATE").length} raised.`);

  /* ---- Pass 3: reference matches, amount differs ---- */
  for (const l of remL()) {
    const s = remS().find((x) => x.ref === l.ref);
    if (s) {
      usedL.add(l.id);
      usedS.add(s.id);
      exceptions.push({
        type: "AMOUNT_MISMATCH",
        ledgerRows: [l.id],
        stmtRows: [s.id],
        diff: +(s.amt - l.amt).toFixed(2),
        note: `Reference ${l.ref} agrees; amounts differ by ${(s.amt - l.amt).toFixed(2)}.`,
      });
    }
  }
  trace.push(`Pass 3 (ref-only): ${exceptions.filter((e) => e.type === "AMOUNT_MISMATCH").length} raised.`);

  /* ---- Pass 4: consolidation probe (many-to-one) ---- */
  for (const s of remS()) {
    const combo = findConsolidation(s, remL());
    if (combo) {
      combo.forEach((l) => usedL.add(l.id));
      usedS.add(s.id);
      exceptions.push({
        type: "CONSOLIDATION",
        ledgerRows: combo.map((l) => l.id),
        stmtRows: [s.id],
        diff: 0,
        note: `Statement line ${s.id} equals the sum of ${combo.map((l) => l.id).join(" + ")} exactly, with a shared narrative token.`,
      });
    }
  }
  trace.push(`Pass 4 (consolidation): ${exceptions.filter((e) => e.type === "CONSOLIDATION").length} raised.`);

  /* ---- Pass 5: residuals ---- */
  for (const l of remL()) {
    usedL.add(l.id);
    exceptions.push({
      type: "LEDGER_ONLY",
      ledgerRows: [l.id],
      stmtRows: [],
      diff: l.amt,
      note: `Ledger entry ${l.id} (${l.ref}) has no statement counterpart — possible timing.`,
    });
  }
  for (const s of remS()) {
    usedS.add(s.id);
    const unknown = !knownCodes.has(s.code);
    exceptions.push({
      type: unknown ? "UNKNOWN_CODE" : "STATEMENT_ONLY",
      ledgerRows: [],
      stmtRows: [s.id],
      diff: s.amt,
      note: unknown
        ? `Statement line ${s.id} carries transaction code '${s.code}', which is not in the code dictionary.`
        : `Statement line ${s.id} has no ledger counterpart.`,
    });
  }
  trace.push(
    `Pass 5 (residuals): ${exceptions.filter((e) => e.type === "LEDGER_ONLY").length} ledger-only, ` +
      `${exceptions.filter((e) => ["STATEMENT_ONLY", "UNKNOWN_CODE"].includes(e.type)).length} statement-only.`
  );
  trace.push(`Complete: ${matched.length} matched, ${exceptions.length} exception groups.`);

  return { matched, exceptions, trace };
}

export { KNOWN_CODES };
