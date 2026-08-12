# Reconciliation Workbench — live demo

Start-of-day nostro reconciliation: a deterministic matching engine, three **live**
LLM agents (Investigator, Checker, Scribe) running real tool-use loops against the
Anthropic API, human-in-the-loop review, and persistent memory via a known-issues log
the agents actually write to.

## Run it

```bash
npm install
cp .env.example .env      # then paste your Anthropic API key into it
npm run dev
```

Open the printed localhost URL. Click **Use sample files** (or drag the two files from
`data/` onto the upload slots), then **Run start-of-day reconciliation**.

Without a key the run button is disabled and a banner says so — there is no scripted
mode to fall back to.

### The key never reaches the browser

`ANTHROPIC_API_KEY` is read by the Vite dev-server process (`server/plugin.js`) and
used there. The browser POSTs a prompt to `/api/agent/<name>` and reads back a stream
of events. **Do not rename the variable to `VITE_ANTHROPIC_API_KEY`** — Vite inlines
any `VITE_`-prefixed variable into the client bundle, which would publish your key.

Because the agent API is dev-server middleware, `npm run build` produces a static
bundle with no agents. This is a laptop demo, not a deployable app.

## What is real

| Component | Status |
|---|---|
| `data/internal_ledger.xlsx`, `data/statement_mt940.xlsx` | Real xlsx files, 200 rows each, parsed in-browser via SheetJS. Edit them and the run changes. |
| `src/engine/matcher.js` | Real deterministic code — 5 matching passes, genuinely computed on the uploaded rows. No model involved. |
| Investigator / Checker / Scribe | Live Anthropic API calls with real tool-use loops. Their system prompts **are** `agents/<name>/SKILL.md`, read from disk per request — edit a spec and the next run behaves differently. |
| Agent activity / chain of thought | Streamed from the model (`thinking: adaptive`, summarized). Not scripted, not replayed. |
| Tool calls | Real: the model chooses the tool and arguments, `server/tools.js` executes the lookup, the result goes back into its context. A bad reference genuinely returns "not found". |
| Data behind the tools | Synthetic (`data/fixtures/*.json`) — there is no real correspondent bank. The *call* is real; the archive it reads is invented. |
| `data/known_issues.log` | Real file. The Scribe's `memory_write` appends to it on disk, so a learned rule survives a page reload and is visible on the next run. |

**The demo fails loudly.** If an API call errors, the run halts with the error on
screen. Nothing is silently substituted.

## Folder map

```
recon-workbench/
├── data/
│   ├── internal_ledger.xlsx      # synthetic ledger (200 rows, 5 seeded issues)
│   ├── statement_mt940.xlsx      # synthetic correspondent statement (200 lines)
│   ├── known_issues.log          # persistent memory (append-only, written by Scribe)
│   └── fixtures/                 # what the agents' tools read
│       ├── payment_instructions.json
│       ├── gateway_log.json
│       ├── swift_archive.json
│       ├── fee_schedule.json
│       └── policy.json
├── agents/                       # ONLY real agents: each file is a system prompt
│   ├── investigator/SKILL.md     # ← used verbatim as the Investigator's system prompt
│   ├── checker/SKILL.md          # ← used verbatim as the Checker's system prompt
│   └── scribe/SKILL.md           # ← used verbatim as the Scribe's system prompt
├── server/
│   ├── plugin.js                 # Vite middleware: /api/agent/<name> (SSE), /api/health
│   ├── agents.js                 # the tool-use loop; streams thinking/tool calls
│   └── tools.js                  # tool definitions + their backends
├── src/
│   ├── engine/matcher.js         # THE deterministic code (5 passes)
│   ├── engine/README.md          # its spec — documentation, not a prompt
│   ├── api/agents.js             # browser-side SSE client
│   ├── api/prompts.js            # the case handed to each agent
│   ├── data/theme.js             # colours and labels only — no agent behaviour
│   ├── pages/KnownIssues.jsx     # breadcrumb page reading the log file
│   └── App.jsx                   # dashboard, sidebar, HITL flow
└── scripts/
    ├── generate-data.mjs      # npm run generate-data — rebuilds both xlsx + fixtures
    └── reset-log.mjs          # npm run reset-log
```

## Agent tools

| Agent | Tools |
|---|---|
| Investigator | `payment_instruction_archive`, `payment_gateway_log`, `swift_archive`, `fee_schedule_lookup`, `calculator`, `memory_read` |
| Checker | `calculator`, `policy_lookup`, `memory_read` |
| Scribe | `memory_read`, `memory_write` (writes to `data/known_issues.log`) |

Each agent also has one terminal tool (`submit_finding` / `submit_verdict` /
`submit_narrative`) that ends its loop and returns structured output.

## The 5 seeded issues

The matcher raises these deterministically; what the agents conclude about them is up
to the agents, and can vary between runs.

200 ledger entries against 200 statement lines. 195 pairs match exactly on the
first pass; five groups survive:

1. **Amount mismatch** — L041 keyed 12,540.00 against an instruction of 12,450.00
2. **Duplicate** — S081 and S082 both debit one instruction (L081); a funds
   recall over USD 5,000, so policy 4.1 forces human approval
3. **Consolidation** — S161 (5,500.00) = L161 (2,000.00) + L162 (3,500.00)
4. **Ledger-only** — L121 released 17:42, after the correspondent's 17:00 CET cutoff
5. **Unknown code `NSTD`** — S191, 412.37 = Q3 custody charges 341.12 +
   commissions 71.25, both on the fee schedule. Candidate for a new standing rule.

Regenerate the data with `npm run generate-data`. It is seeded, so it rebuilds
byte-identically; edit `scripts/generate-data.mjs` to change the mix.

## Demo tips

- Run `npm run reset-log` between rehearsals — the Scribe genuinely appends to
  `known_issues.log`, so entries accumulate across runs.
- Row-by-row inspection (section C) filters to matched vs exception rows.
- The Known Issues breadcrumb gains a "+N new" badge once the Scribe writes.
- To make it fail interestingly, edit an amount in the ledger xlsx and re-upload: the
  matcher recomputes and the agents investigate whatever it now raises.
- Agents run on the model named in each `agents/<name>/SKILL.md` frontmatter.
  `ANTHROPIC_MODEL` in `.env` overrides all three.
