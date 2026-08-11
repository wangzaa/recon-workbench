---
name: matcher
type: deterministic-code
entry: src/engine/matcher.js
description: Deterministic reconciliation engine. Runs first on every start-of-day cycle. Matches internal ledger entries against correspondent MT940 statement lines and raises exception groups for everything it cannot resolve by rule. Never guesses — anything ambiguous is an exception.
---

# Matcher (deterministic code)

## Role
The Matcher is NOT an LLM. It is plain, auditable code (see `entry`). It exists because
exact matching, tolerance matching, and arithmetic are jobs for deterministic logic —
fast, cheap, repeatable, and explainable line-by-line to an auditor.

## Inputs
- `internal_ledger.xlsx` — columns: Entry ID, Booking Date, Reference, Description, Amount USD
- `statement_mt940.xlsx` — columns: Line ID, Tag, Txn Code, Reference, Narrative, Amount USD
- `known_issues.log` — standing rules from persistent memory (applied as matching hints)

## Matching passes (in order)
1. **Exact** — Reference + signed Amount identical on both sides → matched pair.
2. **Duplicate detection** — two or more statement lines share Reference + Amount with a
   single ledger entry → raise DUPLICATE exception (do not auto-net).
3. **Reference-only** — Reference matches but amounts differ → raise AMOUNT_MISMATCH
   exception with the computed difference.
4. **Consolidation probe** — for each unmatched statement line, test whether any
   combination (subset-sum, max 4 items) of unmatched ledger entries sums exactly to its
   amount AND shares a narrative token → raise CONSOLIDATION candidate (many-to-one).
5. **Residuals** — unmatched ledger entries → LEDGER_ONLY (possible timing);
   unmatched statement lines → STATEMENT_ONLY (possible fees/unknown activity).
   Statement lines whose Txn Code is not in the code dictionary → additionally
   flag UNKNOWN_CODE.

## Outputs
- `matched[]` — pairs with pass number that produced them
- `exceptions[]` — typed exception groups with member row IDs and computed differences

## Hard rules
- Never mutate input data.
- Never resolve an exception — classification and evidence only. Resolution belongs to
  the Investigator and, ultimately, a human.
- Every match must cite the pass that produced it (audit trail).
