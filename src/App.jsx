import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import * as XLSX from "xlsx";
import { runMatcher } from "./engine/matcher.js";
import { THEME as T, AGENTS, SEVERITY, EXCEPTION_TITLES, fmt, fmtSigned } from "./data/theme.js";
import { runAgent, checkHealth } from "./api/agents.js";
import { investigatorPrompt, checkerPrompt, scribePrompt } from "./api/prompts.js";
import KnownIssuesPage from "./pages/KnownIssues.jsx";
import PoliciesPage from "./pages/Policies.jsx";

/* ---------- xlsx parsing ---------- */
async function parseWorkbook(arrayBuffer, kind) {
  const wb = XLSX.read(arrayBuffer, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 }).filter((r) => r.length);
  const body = rows.slice(1); // skip header
  if (kind === "ledger") {
    return body.map((r) => ({
      id: String(r[0]),
      date: String(r[1]),
      ref: String(r[2]),
      desc: String(r[3]),
      amt: Number(r[4]),
    }));
  }
  return body.map((r) => ({
    id: String(r[0]),
    tag: String(r[1]),
    code: String(r[2]),
    ref: String(r[3]),
    narrative: String(r[4]),
    amt: Number(r[5]),
  }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hoisted: passing these inline would defeat React.memo on <InspectTable>.
const LEDGER_HEAD = ["ID", "Ref", "Description", "USD", "Status"];
const STATEMENT_HEAD = ["Line", "Code", "Narrative", "USD", "Status"];

/* ================================================================ */

export default function App() {
  const [page, setPage] = useState("dashboard"); // dashboard | known-issues | policies
  // stages: idle → matching → investigating → checking → review → drafting → complete
  const [stage, setStage] = useState("idle");
  const [files, setFiles] = useState({ ledger: null, statement: null });
  const [rows, setRows] = useState({ ledger: [], statement: [] });
  const [parseError, setParseError] = useState(null);

  const [log, setLog] = useState([]);
  const [activeAgent, setActiveAgent] = useState(null);
  const [matchResult, setMatchResult] = useState(null); // { matched, exceptions, trace }
  const [matchedCount, setMatchedCount] = useState(0);
  const [exceptions, setExceptions] = useState([]); // matcher groups + live agent output
  const [revealed, setRevealed] = useState([]);
  const [checkerDone, setCheckerDone] = useState({});
  const [decisions, setDecisions] = useState({});
  const [narratives, setNarratives] = useState([]);
  const [newIssues, setNewIssues] = useState([]); // appended KI entries this run
  const [expanded, setExpanded] = useState(null);
  const [inspectFilter, setInspectFilter] = useState("all"); // all | matched | exception
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [parseMs, setParseMs] = useState({});   // measured, per file — not decoration
  const [runError, setRunError] = useState(null);   // set when a live agent call fails; the run stops
  const [health, setHealth] = useState(null);       // is the agent API configured?

  const logRef = useRef(null);
  const runningRef = useRef(false);
  const abortRef = useRef(null);  // aborts the in-flight agent request on reset
  const runIdRef = useRef(0);     // bumped on reset; stale callbacks check against it

  /** Begin a run: cancel anything in flight and take a fresh generation token. */
  const startRun = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = new AbortController();
    runIdRef.current += 1;
    runningRef.current = true;
    return { id: runIdRef.current, signal: abortRef.current.signal };
  }, []);

  /** Stop everything: abort the request, drop the loop, invalidate late writes. */
  const stopRun = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    runIdRef.current += 1;
    runningRef.current = false;
  }, []);

  // A full run streams well over a thousand lines. Keeping them all makes the
  // page unresponsive by the time the Scribe finishes, and nobody scrolls back
  // that far — the transcript of record is the narrative, not this panel.
  const LOG_LIMIT = 400;
  const pushLog = useCallback((agent, text, type = "thought") => {
    setLog((l) => {
      const next = [...l, { agent, text, type, ts: new Date().toLocaleTimeString("en-GB", { hour12: false }) }];
      return next.length > LOG_LIMIT ? next.slice(next.length - LOG_LIMIT) : next;
    });
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  useEffect(() => {
    checkHealth().then(setHealth);
  }, []);

  /* ---------- file handling: parses REAL xlsx ---------- */
  // One picker, both files. Which workbook is the ledger and which is the
  // statement is worked out from the header row, so the order they are
  // selected in does not matter.
  const sniffKind = (headerRow) => {
    const head = headerRow.map((c) => String(c || "").toLowerCase()).join(" ");
    if (head.includes("txn code") || head.includes("tag") || head.includes("narrative")) return "statement";
    if (head.includes("entry id") || head.includes("booking date") || head.includes("description")) return "ledger";
    return null;
  };

  /**
   * Load the two workbooks from data/ (served at the site root by Vite's
   * publicDir). One click, no file dialog — the demo always runs against the
   * files in the repo, and editing them changes the run.
   */
  const loadFromDataFolder = async () => {
    setParseError(null);
    setLoadingFiles(true);
    try {
      const names = ["internal_ledger.xlsx", "statement_mt940.xlsx"];
      const picked = await Promise.all(
        names.map(async (name) => {
          const res = await fetch(`/${name}`);
          if (!res.ok) throw new Error(`${name} — HTTP ${res.status}`);
          return new File([await res.arrayBuffer()], name);
        })
      );
      // Same path as any other load: the header row decides which is which.
      await handleFiles(picked);
    } catch (e) {
      setParseError(`Could not read the files in data/. Run via \`npm run dev\` so the folder is served. ${e.message}`);
    } finally {
      setLoadingFiles(false);
    }
  };

  const handleFiles = async (fileList) => {
    const picked = Array.from(fileList || []);
    if (picked.length === 0) return;
    setParseError(null);

    const nextRows = {};
    const nextFiles = {};
    const problems = [];

    const timings = {};
    for (const f of picked) {
      try {
        const t0 = performance.now();
        const buf = await f.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 }).filter((r) => r.length);
        const kind = sniffKind(grid[0] || []);
        if (!kind) {
          problems.push(`${f.name}: could not tell whether this is the ledger or the statement from its header row.`);
          continue;
        }
        nextRows[kind] = await parseWorkbook(buf, kind);
        nextFiles[kind] = f.name;
        timings[kind] = performance.now() - t0;
      } catch (e) {
        problems.push(`${f.name}: ${e.message}`);
      }
    }

    if (Object.keys(nextRows).length) {
      setRows((r) => ({ ...r, ...nextRows }));
      setFiles((prev) => ({ ...prev, ...nextFiles }));
      setParseMs((p) => ({ ...p, ...timings }));
    }
    if (problems.length) setParseError(problems.join(" "));
  };

  const bothLoaded = files.ledger && files.statement && rows.ledger.length && rows.statement.length;

  /* ---------- streaming helpers ---------- */

  // Buffers streamed thinking/text and flushes it into the activity log a
  // sentence at a time, so the chain of thought reads rather than stutters.
  const makeSink = useCallback(
    (agentKey) => {
      let buf = "";
      const emitLine = (chunk) => {
        if (chunk) pushLog(agentKey, chunk, "thought");
      };
      const flush = (force) => {
        if (force) {
          const rest = buf.trim();
          buf = "";
          emitLine(rest);
          return;
        }
        // Consume whole sentences/lines. Always slice before testing the chunk,
        // or a blank line would sit at the head of the buffer and stall the flush.
        for (;;) {
          const m = buf.match(/^[\s\S]*?(?:[.!?:](?=\s)|\n)/);
          if (!m) return;
          buf = buf.slice(m[0].length);
          emitLine(m[0].trim());
        }
      };
      return {
        push: (text) => {
          buf += text;
          if (buf.length > 4000) buf = buf.slice(-4000);
          flush(false);
        },
        end: () => flush(true),
      };
    },
    [pushLog]
  );

  const patchEx = useCallback((id, patch) => {
    setExceptions((list) => list.map((e) => (e.id === id ? { ...e, pb: { ...e.pb, ...patch } } : e)));
  }, []);

  /** Wire one agent run's event stream into the activity log. */
  const streamAgent = useCallback(
    async (agentKey, prompt, run) => {
      const sink = makeSink(agentKey);
      const live = () => runIdRef.current === run.id;
      try {
        return await runAgent(agentKey, prompt, (ev) => {
          if (!live()) return; // reset pressed — drop the event on the floor
          if (ev.t === "thinking" || ev.t === "text") {
            sink.push(ev.text);
          } else if (ev.t === "turn_end") {
            sink.end();
          } else if (ev.t === "tool_call") {
            sink.end();
            const args = Object.entries(ev.input)
              .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
              .join(", ");
            pushLog(agentKey, `Tool call → ${ev.name}(${args})`, ev.name.startsWith("memory") ? "memory" : "tool");
          } else if (ev.t === "tool_result") {
            const r = ev.result || {};
            const summary =
              r.error ? `error — ${r.error}`
              : ev.name === "calculator" ? `${r.expression} = ${fmt(r.rounded_2dp)}`
              : ev.name === "memory_read" ? `${r.entry_count} standing rule(s) matched`
              : ev.name === "memory_write" ? (r.written ? `${r.id} appended to known_issues.log` : r.error)
              : ev.name === "swift_archive" ? `${r.message_count} SWIFT message(s) on file`
              : ev.name === "policy_lookup" ? `${r.clause_count} clause(s) returned`
              : "result returned";
            pushLog(agentKey, `  ↳ ${summary}`, ev.name.startsWith("memory") ? "memory" : "tool");
          }
        }, run.signal);
      } finally {
        if (live()) sink.end();
      }
    },
    [makeSink, pushLog]
  );

  const failRun = useCallback(
    (agentKey, err) => {
      pushLog(agentKey, `RUN HALTED — ${err.message}`, "escalate");
      setRunError(err.message);
      setActiveAgent(null);
      runningRef.current = false;
    },
    [pushLog]
  );

  /* ---------- the orchestrated run ---------- */
  const runPipeline = async () => {
    if (runningRef.current || !bothLoaded) return;
    const run = startRun();
    const live = () => runIdRef.current === run.id;
    setRunError(null);

    setStage("matching");
    setActiveAgent("matcher");

    // REAL deterministic run — plain code, no model involved.
    const t0 = performance.now();
    const result = runMatcher(rows.ledger, rows.statement);
    const matchMs = performance.now() - t0;
    setMatchResult(result);

    // Control totals, summed from the parsed rows. Nothing here is stored in
    // the app — if the files change, these change.
    const total = (rs) => rs.reduce((a, r) => a + r.amt, 0);
    const lTot = total(rows.ledger), sTot = total(rows.statement);
    pushLog("matcher",
      `Control totals — ledger ${fmtSigned(lTot)}, statement ${fmtSigned(sTot)}, difference ${fmtSigned(lTot - sTot)}.`,
      "result");

    for (const line of result.trace) {
      pushLog("matcher", line, line.startsWith("Pass") || line.startsWith("Complete") ? "result" : "action");
    }
    pushLog("matcher",
      `${rows.ledger.length} x ${rows.statement.length} rows compared across 5 passes in ${matchMs.toFixed(1)} ms.`,
      "result");
    setMatchedCount(result.matched.length);

    const enriched = result.exceptions.map((ex, i) => ({
      ...ex,
      id: `BRK-${i + 1}`,
      pb: {
        title: EXCEPTION_TITLES[ex.type] || "Exception",
        headline: null,
        keyPoints: null,
        finding: null,
        proposed: null,
        checker: null,
        narrative: null,
        newKnownIssue: null,
      },
    }));
    setExceptions(enriched);


    /* Investigator — live, one agent run per exception */
    setStage("investigating");
    setActiveAgent("investigator");

    const findings = {};
    for (const ex of enriched) {
      setRevealed((r) => [...r, ex.id]);
      if (!live()) return;
      try {
        const finding = await streamAgent("investigator", investigatorPrompt(ex, rows), run);
        if (!live()) return;
        findings[ex.id] = finding;
        patchEx(ex.id, {
          headline: finding.headline,
          keyPoints: finding.key_points,
          finding: finding.finding,
          proposed: finding.proposed_action,
          classification: finding.classification,
          confidence: finding.confidence,
          evidence: finding.evidence,
          newPattern: finding.new_pattern || null,
        });
      } catch (err) {
        if (!live() || err?.name === "AbortError") return; // reset, not a failure
        failRun("investigator", err);
        return;
      }
    }

    /* Checker — live, independent context per exception */
    setStage("checking");
    setActiveAgent("checker");

    let nEsc = 0;
    for (const ex of enriched) {
      if (!live()) return;
      try {
        const verdict = await streamAgent("checker", checkerPrompt(ex, rows, findings[ex.id]), run);
        if (!live()) return;
        const escalate = verdict.verdict !== "VERIFIED";
        if (escalate) nEsc++;
        patchEx(ex.id, {
          checker: {
            verdict: escalate ? "escalate" : "verified",
            raw: verdict.verdict,
            note: verdict.note,
            clauses: verdict.policy_clauses,
            recheck: verdict.arithmetic_recheck,
          },
        });
        setCheckerDone((c) => ({ ...c, [ex.id]: true }));
        pushLog(
          "checker",
          `${ex.id}: ${verdict.verdict} — ${verdict.note}`,
          escalate ? "escalate" : "result"
        );
      } catch (err) {
        if (!live() || err?.name === "AbortError") return;
        failRun("checker", err);
        return;
      }
    }

    if (!live()) return;
    setActiveAgent(null);
    setStage("review");
    runningRef.current = false;
  };

  /* ---------- HITL ---------- */
  const decide = (id, decision) => {
    setDecisions((d) => ({ ...d, [id]: decision }));
    pushLog("checker", `Human decision on ${id}: ${decision === "approved" ? "Approved" : "Escalated to nostro control"}`, "human");
  };
  const allDecided = exceptions.length > 0 && exceptions.every((e) => decisions[e.id]);

  const draftNarratives = async () => {
    if (runningRef.current) return;
    const run = startRun();
    const live = () => runIdRef.current === run.id;
    setRunError(null);
    setStage("drafting");
    setActiveAgent("scribe");

    for (const ex of exceptions) {
      if (!live()) return;
      try {
        const out = await streamAgent("scribe", scribePrompt(ex, rows, decisions[ex.id]), run);
        if (!live()) return;
        patchEx(ex.id, { narrative: out.narrative });
        setNarratives((n) => [...n, ex.id]);

        const written = (out.memory_written || "none").trim();
        if (written && written.toLowerCase() !== "none") {
          setNewIssues((k) => [...k, { id: written, added: new Date().toISOString().slice(0, 10) }]);
          pushLog("scribe", `Persistent memory updated: ${written} written to data/known_issues.log`, "memory");
        }
      } catch (err) {
        if (!live() || err?.name === "AbortError") return;
        failRun("scribe", err);
        return;
      }
    }

    if (!live()) return;
    setActiveAgent(null);
    setStage("complete");
    runningRef.current = false;
  };

  const reset = () => {
    stopRun(); // abort the in-flight request and invalidate any late callbacks
    setStage("idle"); setFiles({ ledger: null, statement: null }); setRows({ ledger: [], statement: [] });
    setLog([]); setActiveAgent(null); setMatchResult(null); setMatchedCount(0);
    setExceptions([]); setRevealed([]); setCheckerDone({});
    setDecisions({}); setNarratives([]); setNewIssues([]); setExpanded(null); setParseError(null); setRunError(null); setParseMs({});
  };

  // Clause numbers the Checker cited on this run — highlighted on the Policies tab.
  const citedClauses = [...new Set(exceptions.flatMap((e) => e.pb.checker?.clauses || []))];

  /* ---------- row status index for inspection table ---------- */
  const rowStatus = useMemo(() => {
    const idx = {};
    if (matchResult) {
      matchResult.matched.forEach((m) => { idx[m.ledger] = { s: "matched", with: m.stmt, pass: m.pass }; idx[m.stmt] = { s: "matched", with: m.ledger, pass: m.pass }; });
      exceptions.forEach((ex) => {
        [...ex.ledgerRows, ...ex.stmtRows].forEach((id) => { idx[id] = { s: "exception", brk: ex.id, type: ex.type }; });
      });
    }
    return idx;
  }, [matchResult, exceptions]);

  // Stable row arrays, so <InspectTable> can skip re-rendering 400 rows every
  // time a counter ticks or a log line streams in.
  const ledgerInspectRows = useMemo(
    () => rows.ledger.filter((r) => filterRow(rowStatus[r.id], inspectFilter)).map((r) => [r.id, r.ref, r.desc, fmtSigned(r.amt), rowStatus[r.id]]),
    [rows.ledger, rowStatus, inspectFilter]
  );
  const statementInspectRows = useMemo(
    () => rows.statement.filter((r) => filterRow(rowStatus[r.id], inspectFilter)).map((r) => [r.id, r.code, r.narrative, fmtSigned(r.amt), rowStatus[r.id]]),
    [rows.statement, rowStatus, inspectFilter]
  );

  /* ================= render ================= */
  return (
    <div style={{ fontFamily: "var(--font-sans)", background: T.paper, minHeight: "100vh", color: T.ink }}>


      {/* ---------- Header ---------- */}
      <header style={{ background: T.ink, color: "#fff", padding: "14px 24px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
        <h1 style={{ fontFamily: "var(--font-serif)", fontSize: 21, fontWeight: 800, margin: 0, letterSpacing: "-0.02em" }}>
          Start-of-Day Reconciliation
        </h1>
        {stage !== "idle" && page === "dashboard" && (
          <button className="btn btn-sm" onClick={reset} style={{ background: "transparent", border: "1px solid #ffffff55", color: "#fff" }}>
            Reset run
          </button>
        )}
      </header>

      {/* ---------- Breadcrumb ---------- */}
      <nav style={{ padding: "10px 24px", borderBottom: `1px solid ${T.line}`, background: "#fff", display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
        <a href="#" onClick={(e) => { e.preventDefault(); setPage("dashboard"); }}
           style={{ color: page === "dashboard" ? T.ink : T.blue, fontWeight: page === "dashboard" ? 700 : 500, textDecoration: "none" }}>
          Dashboard
        </a>
        <span style={{ color: T.steel }}>/</span>
        <a href="#" onClick={(e) => { e.preventDefault(); setPage("known-issues"); }}
           style={{ color: page === "known-issues" ? T.ink : T.blue, fontWeight: page === "known-issues" ? 700 : 500, textDecoration: "none" }}>
          Known issues log
        </a>
        <span style={{ color: T.steel }}>/</span>
        <a href="#" onClick={(e) => { e.preventDefault(); setPage("policies"); }}
           style={{ color: page === "policies" ? T.ink : T.blue, fontWeight: page === "policies" ? 700 : 500, textDecoration: "none" }}>
          Policies
        </a>
        {newIssues.length > 0 && page === "dashboard" && (
          <span style={{ marginLeft: 6, fontFamily: "var(--font-mono)", fontSize: 10.5, color: T.purple, background: T.purpleBg, border: `1px solid ${T.purple}33`, borderRadius: 4, padding: "1px 6px" }}>
            +{newIssues.length} new
          </span>
        )}
      </nav>

      {page === "dashboard" && health && !health.live && (
        <div style={{ padding: "10px 24px", background: T.amberBg, borderBottom: `1px solid ${T.amber}44`, fontSize: 12.5, color: T.amber }}>
          <strong>Agents offline.</strong> {health.detail}
        </div>
      )}
      {page === "dashboard" && runError && (
        <div style={{ padding: "10px 24px", background: T.redBg, borderBottom: `1px solid ${T.red}44`, fontSize: 12.5, color: T.red }}>
          <strong>Run halted.</strong> {runError} — nothing was substituted; fix the cause and press Reset run.
        </div>
      )}

      {page === "known-issues" ? (
        <KnownIssuesPage newIssues={newIssues} onBack={() => setPage("dashboard")} />
      ) : page === "policies" ? (
        <PoliciesPage citedClauses={citedClauses} onBack={() => setPage("dashboard")} />
      ) : (
        <div style={{ display: "flex", gap: 20, padding: 20, alignItems: "flex-start", flexWrap: "wrap" }}>

          {/* ================= LEFT SIDEBAR: agents + activity ================= */}
          <aside style={{ flex: "0 1 340px", minWidth: 290, display: "flex", flexDirection: "column", gap: 16, position: "sticky", top: 16 }}>
            <section style={{ ...panel(), padding: 0, overflow: "hidden", flex: 1 }}>
              <div style={{ padding: "12px 14px 6px" }}>
                <SectionTitle title="Agent activity — chain of thought" />
              </div>
              <div ref={logRef} style={{ maxHeight: "56vh", overflowY: "auto", padding: "0 12px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
                {log.length === 0 && (
                  <div style={{ fontSize: 12.5, color: T.steel, padding: "6px 2px 14px" }}>
                    Load both files and run the reconciliation. Every agent step — actions, tool calls, reasoning, hand-offs, memory writes — streams here.
                  </div>
                )}
                {log.map((entry, i) => <LogEntry key={i} entry={entry} />)}
              </div>
            </section>
          </aside>

          {/* ================= MAIN ================= */}
          <main style={{ flex: "1 1 600px", minWidth: 340, display: "flex", flexDirection: "column", gap: 16 }}>

            {/* Dashboard — static, always on, always first */}
            <section style={panel()}>
              <SectionTitle title="Run dashboard" />
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <Metric label="Ledger entries" value={rows.ledger.length || "—"} />
                <Metric label="Statement lines" value={rows.statement.length || "—"} />
                <Metric label="Auto-matched" value={stage === "idle" ? "—" : matchedCount} accent={T.green} sub={stage !== "idle" && rows.ledger.length ? `${Math.round((matchedCount / rows.ledger.length) * 100)}% of ledger` : ""} live={stage === "matching"} />
                <Metric label="Exceptions raised" value={stage === "idle" ? "—" : revealed.length} accent={revealed.length ? T.amber : T.steel} />
                <Metric label="Reviewed (HITL)" value={stage === "idle" ? "—" : Object.keys(decisions).length} accent={allDecided ? T.green : T.blue} sub={exceptions.length ? `of ${exceptions.length}` : ""} />
                <Metric label="Run status" small accent={stage === "complete" ? T.green : stage === "idle" ? T.steel : T.blue} live={["matching", "investigating", "checking", "drafting"].includes(stage)}
                  value={stage === "idle" ? "Not started" : stage === "matching" ? "Matching" : stage === "investigating" ? "Investigating" : stage === "checking" ? "Checking" : stage === "review" ? "Review" : stage === "drafting" ? "Drafting" : "Complete"} />
              </div>
            </section>

            {/* Load files — one button, straight from data/ */}
            <section style={panel()}>
              <SectionTitle title="Load today's files" />
              <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  className="btn btn-outline"
                  onClick={loadFromDataFolder}
                  disabled={loadingFiles || stage !== "idle"}
                  title="Loads internal_ledger.xlsx and statement_mt940.xlsx from the data folder"
                >
                  {loadingFiles ? "Loading…" : "Upload files"}
                </button>
                <button
                  className="btn btn-primary"
                  onClick={runPipeline}
                  disabled={!bothLoaded || !health?.live || stage !== "idle"}
                  title={!bothLoaded ? "Load the ledger and the statement first" : !health?.live ? "Agent API is not configured" : ""}
                >
                  Begin Reconciliation
                </button>
                {health?.live && (
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: T.steel }}>
                    agents live · {health.model}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", gap: 18, flexWrap: "wrap", marginTop: 14 }}>
                {[
                  { slot: "ledger", label: "Internal ledger" },
                  { slot: "statement", label: "Correspondent statement (MT940)" },
                ].map(({ slot, label }) => (
                  <div key={slot} style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 12.5 }}>
                    <span style={{ color: T.inkSoft }}>{label}:</span>
                    {files[slot] ? (
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: T.green }}>
                        {files[slot]} · {rows[slot].length} rows
                        {parseMs[slot] != null && ` · parsed in ${parseMs[slot].toFixed(0)} ms`}
                      </span>
                    ) : (
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: T.steel }}>not loaded</span>
                    )}
                  </div>
                ))}
              </div>

              {parseError && <div style={{ marginTop: 10, fontSize: 12.5, color: T.red }}>{parseError}</div>}
            </section>

            {/* (f) Row-by-row inspection */}
            {matchResult && (
              <section className="fade" style={panel()}>
                <SectionTitle title="Row-by-row inspection"
                  right={
                    <div style={{ display: "flex", gap: 6 }}>
                      {["all", "matched", "exception"].map((f) => (
                        <button key={f} onClick={() => setInspectFilter(f)}
                          style={{ ...ghostBtn(), padding: "4px 10px", fontSize: 11.5, background: inspectFilter === f ? T.ink : "#fff", color: inspectFilter === f ? "#fff" : T.ink }}>
                          {f === "all" ? "All rows" : f === "matched" ? "Matched" : "Exceptions"}
                        </button>
                      ))}
                    </div>
                  } />
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                  <InspectTable title={`Internal ledger — ${files.ledger}`} head={LEDGER_HEAD} rows={ledgerInspectRows} />
                  <InspectTable title={`Statement — ${files.statement}`} head={STATEMENT_HEAD} rows={statementInspectRows} />
                </div>
              </section>
            )}

            {/* (e) Exceptions & investigation */}
            {revealed.length > 0 && (
              <section className="fade" style={panel()}>
                <SectionTitle title="Exceptions & investigation"
                  right={<span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: T.steel }}>{revealed.length} of {exceptions.length} groups</span>} />
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {exceptions.filter((e) => revealed.includes(e.id)).map((ex) => (
                    <ExceptionCard key={ex.id} ex={ex} rows={rows}
                      checkerDone={!!checkerDone[ex.id]}
                      decision={decisions[ex.id]} stage={stage}
                      expanded={expanded === ex.id}
                      onToggle={() => setExpanded(expanded === ex.id ? null : ex.id)}
                      onDecide={decide} narrativeReady={narratives.includes(ex.id)} />
                  ))}
                </div>
                {stage === "review" && (
                  <div className="fade" style={{ marginTop: 14, padding: 12, background: T.blueBg, border: `1px solid ${T.blue}33`, borderRadius: 8, fontSize: 13 }}>
                    <strong>Review required.</strong> Approve or escalate each break. Checker escalations are flagged in red.
                  </div>
                )}
                {stage === "review" && allDecided && (
                  <div className="fade" style={{ marginTop: 12 }}>
                    <button className="btn btn-primary" onClick={draftNarratives}>Draft resolution narratives</button>
                  </div>
                )}
              </section>
            )}

            {/* (h) Narratives */}
            {narratives.length > 0 && (
              <section className="fade" style={panel()}>
                <SectionTitle title="Resolution narratives — audit-ready"
                  right={<Chip color={AGENTS.scribe.color} bg={AGENTS.scribe.bg}>Scribe</Chip>} />
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {exceptions.filter((e) => narratives.includes(e.id)).map((ex) => (
                    <div key={ex.id} className="fade" style={{ border: `1px solid ${T.line}`, borderRadius: 8, overflow: "hidden" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", background: T.paper, borderBottom: `1px solid ${T.line}` }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600 }}>{ex.id}</span>
                        <span style={{ fontSize: 12.5, color: T.inkSoft }}>{ex.pb.title}</span>
                        <span style={{ marginLeft: "auto" }}>
                          <Chip color={decisions[ex.id] === "approved" ? T.green : T.red} bg={decisions[ex.id] === "approved" ? T.greenBg : T.redBg}>
                            {decisions[ex.id] === "approved" ? "Approved" : "Escalated"}
                          </Chip>
                        </span>
                      </div>
                      <p style={{ margin: 0, padding: 12, fontSize: 13, lineHeight: 1.65, whiteSpace: "pre-wrap" }}>{ex.pb.narrative}</p>
                    </div>
                  ))}
                </div>
                {stage === "complete" && (
                  <div className="fade" style={{ marginTop: 14, padding: 12, background: T.greenBg, border: `1px solid ${T.green}33`, borderRadius: 8, fontSize: 13 }}>
                    <strong>Run complete.</strong> {matchResult.matched.length} auto-matched, {exceptions.length} breaks investigated,{" "}
                    {Object.values(decisions).filter((d) => d === "approved").length} approved,{" "}
                    {Object.values(decisions).filter((d) => d === "escalated").length} escalated
                    {newIssues.length > 0 && <> — and {newIssues.length} new pattern learned into the <a href="#" onClick={(e) => { e.preventDefault(); setPage("known-issues"); }} style={{ color: T.purple, fontWeight: 600 }}>known issues log</a></>}.
                  </div>
                )}
              </section>
            )}
          </main>
        </div>
      )}
    </div>
  );
}

/* ================= helpers & sub-components ================= */

function filterRow(status, f) {
  if (f === "all") return true;
  if (!status) return false;
  return status.s === f;
}

function panel() {
  return { background: T.panel, border: `1px solid ${T.line}`, borderRadius: 14, padding: 18 };
}
// Buttons come from pear.css (.btn / .btn-primary / .btn-outline / .btn-sm).
// ghostBtn survives only for the handful of inline chips-with-borders that are
// not really buttons; anything the user presses uses the pill classes.
function ghostBtn() {
  return { fontFamily: "var(--font-sans)", fontSize: 12.5, fontWeight: 500, color: T.ink, background: "#fff", border: `1px solid ${T.line}`, borderRadius: 9999, padding: "7px 14px", cursor: "pointer" };
}

function SectionTitle({ title, right }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
        <h2 style={{ fontFamily: "var(--font-serif)", fontSize: 19, fontWeight: 500, margin: 0, letterSpacing: "-0.01em" }}>{title}</h2>
      </div>
      {right}
    </div>
  );
}

function Chip({ color, bg, children }) {
  return (
    <span style={{ display: "inline-block", fontFamily: "var(--font-mono)", fontSize: 10.5, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color, background: bg, border: `1px solid ${color}33`, borderRadius: 4, padding: "2px 7px", whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

function Spinner({ color = T.blue, size = 14 }) {
  return <span style={{ display: "inline-block", width: size, height: size, border: `2px solid ${color}33`, borderTopColor: color, borderRadius: "50%", animation: "spin 0.8s linear infinite", flexShrink: 0 }} />;
}

function Metric({ label, value, sub, accent = T.ink, small, live }) {
  return (
    <div style={{ flex: "1 1 130px", minWidth: 120, border: `1px solid ${T.line}`, borderRadius: 12, padding: "12px 14px", background: T.paper }}>
      <div style={{ fontFamily: "var(--font-mono)", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", color: T.steel, marginBottom: 4, display: "flex", alignItems: "center", gap: 6 }}>
        {label} {live && <Spinner size={10} color={accent} />}
      </div>
      <div style={{ fontFamily: "var(--font-serif)", fontSize: small ? 17 : 30, fontWeight: 500, color: accent, letterSpacing: "-0.02em", lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: T.steel, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

const LogEntry = React.memo(function LogEntry({ entry }) {
  const a = AGENTS[entry.agent];
  const style =
    entry.type === "tool" ? { borderLeft: `3px solid ${T.blue}`, background: T.blueBg }
    : entry.type === "result" ? { borderLeft: `3px solid ${a.color}`, background: T.paper }
    : entry.type === "handoff" ? { borderLeft: `3px solid ${T.ink}`, background: T.paper }
    : entry.type === "escalate" ? { borderLeft: `3px solid ${T.red}`, background: T.redBg }
    : entry.type === "human" ? { borderLeft: `3px solid ${T.green}`, background: T.greenBg }
    : entry.type === "memory" ? { borderLeft: `3px solid ${T.purple}`, background: T.purpleBg }
    : { borderLeft: `3px solid ${T.line}`, background: "transparent" };
  return (
    <div className="fade" style={{ ...style, borderRadius: 6, padding: "6px 9px" }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 2, flexWrap: "wrap" }}>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 600, color: a.color, textTransform: "uppercase", letterSpacing: "0.06em" }}>{a.name}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: T.steel }}>{entry.ts}</span>
        {entry.type === "tool" && <Chip color={T.blue} bg="#fff">tool call</Chip>}
        {entry.type === "memory" && <Chip color={T.purple} bg="#fff">memory</Chip>}
      </div>
      <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>{entry.text}</div>
    </div>
  );
})

const InspectTable = React.memo(function InspectTable({ title, head, rows }) {
  return (
    <div style={{ flex: "1 1 300px", minWidth: 290, border: `1px solid ${T.line}`, borderRadius: 8, overflow: "hidden" }}>
      <div style={{ padding: "8px 10px", background: T.paper, fontSize: 12, fontWeight: 600, borderBottom: `1px solid ${T.line}`, display: "flex", justifyContent: "space-between", gap: 8 }}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, fontWeight: 500, color: T.steel, flexShrink: 0 }}>{rows.length} rows</span>
      </div>
      <div style={{ maxHeight: 280, overflowY: "auto" }}>
        <table style={{ width: "100%", fontSize: 11 }}>
          <thead>
            <tr>{head.map((h) => (
              <th key={h} style={{ position: "sticky", top: 0, background: "#fff", textAlign: h === "USD" ? "right" : "left", padding: "5px 8px", fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 10, color: T.steel, borderBottom: `1px solid ${T.line}`, zIndex: 1 }}>{h}</th>
            ))}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const status = r[r.length - 1];
              return (
                <tr key={i} style={{ background: status?.s === "exception" ? T.redBg + "66" : "transparent" }}>
                  {r.slice(0, -1).map((c, j) => (
                    <td key={j} style={{ padding: "4px 8px", fontFamily: "var(--font-mono)", fontSize: 10.5, borderBottom: `1px solid ${T.line}66`, textAlign: j === r.length - 3 ? "right" : "left", whiteSpace: j === r.length - 3 ? "nowrap" : "normal" }}>{c}</td>
                  ))}
                  <td style={{ padding: "4px 8px", borderBottom: `1px solid ${T.line}66` }}>
                    {status ? (
                      status.s === "matched"
                        ? <Chip color={T.green} bg={T.greenBg}>✓ P{status.pass}</Chip>
                        : <Chip color={T.red} bg={T.redBg}>{status.brk}</Chip>
                    ) : <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: T.steel }}>—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
})

function MiniRow({ row, side }) {
  return (
    <tr>
      <td style={miniTd()}>{row.id}</td>
      <td style={miniTd()}>{side === "L" ? row.ref : row.code + " · " + row.ref}</td>
      <td style={{ ...miniTd(), color: T.inkSoft }}>{side === "L" ? row.desc : row.narrative}</td>
      <td style={{ ...miniTd(), textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>{fmtSigned(row.amt)}</td>
    </tr>
  );
}
function miniTd() {
  return { padding: "4px 8px", fontFamily: "var(--font-mono)", fontSize: 10.5, borderBottom: `1px solid ${T.line}66` };
}
function rowsHead() {
  return { fontFamily: "var(--font-mono)", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", color: T.steel, marginBottom: 5 };
}

function ExceptionCard({ ex, rows, checkerDone, decision, stage, expanded, onToggle, onDecide, narrativeReady }) {
  const sev = SEVERITY[ex.type] || SEVERITY.STATEMENT_ONLY;
  const ledgerRows = rows.ledger.filter((r) => ex.ledgerRows.includes(r.id));
  const stmtRows = rows.statement.filter((r) => ex.stmtRows.includes(r.id));
  const invDone = Boolean(ex.pb.finding);
  const investigating = !invDone && stage === "investigating";
  const checker = ex.pb.checker;

  return (
    <div className="fade" style={{ border: `1px solid ${expanded ? T.inkSoft : T.line}`, borderRadius: 8, overflow: "hidden", background: "#fff" }}>
      <button onClick={onToggle} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: T.paper, border: "none", borderBottom: expanded ? `1px solid ${T.line}` : "none", cursor: "pointer", textAlign: "left", fontFamily: "inherit", flexWrap: "wrap" }}>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600 }}>{ex.id}</span>
        <Chip color={sev.color} bg={sev.bg}>{sev.label}</Chip>
        <span style={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 140 }}>{ex.pb.title}</span>
        {investigating && <Spinner color={T.amber} />}
        {invDone && !checkerDone && <Chip color={T.amber} bg={T.amberBg}>investigated</Chip>}
        {checkerDone && checker && !decision && (
          <Chip color={checker.verdict === "verified" ? T.green : T.red} bg={checker.verdict === "verified" ? T.greenBg : T.redBg}>
            {checker.verdict === "verified" ? "checker ✓" : `checker: ${checker.raw.toLowerCase()}`}
          </Chip>
        )}
        {decision && <Chip color={decision === "approved" ? T.green : T.red} bg={decision === "approved" ? T.greenBg : T.redBg}>{decision}</Chip>}
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: T.steel }}>{expanded ? "▾" : "▸"}</span>
      </button>

      {expanded && (
        <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 250px", minWidth: 240 }}>
              <div style={rowsHead()}>Internal ledger {ledgerRows.length === 0 && "— no entry"}</div>
              {ledgerRows.length > 0
                ? <table style={{ width: "100%" }}><tbody>{ledgerRows.map((r) => <MiniRow key={r.id} row={r} side="L" />)}</tbody></table>
                : <div style={{ fontSize: 11.5, color: T.steel, fontStyle: "italic", padding: "6px 0" }}>No internal booking for this statement activity</div>}
            </div>
            <div style={{ flex: "1 1 250px", minWidth: 240 }}>
              <div style={rowsHead()}>Correspondent statement {stmtRows.length === 0 && "— no line"}</div>
              {stmtRows.length > 0
                ? <table style={{ width: "100%" }}><tbody>{stmtRows.map((r) => <MiniRow key={r.id} row={r} side="S" />)}</tbody></table>
                : <div style={{ fontSize: 11.5, color: T.steel, fontStyle: "italic", padding: "6px 0" }}>Expected line has not (yet) appeared on the statement</div>}
            </div>
          </div>

          {invDone && (
            <div className="fade" style={{ background: T.amberBg, border: `1px solid ${T.amber}33`, borderRadius: 8, padding: 10 }}>
              <div style={{ ...rowsHead(), color: T.amber, marginBottom: 6 }}>
                Finding & proposed resolution — {ex.pb.classification} · confidence {ex.pb.confidence}
              </div>

              {/* Answer first. */}
              {ex.pb.headline && (
                <div style={{ fontFamily: "var(--font-serif)", fontSize: 16, fontWeight: 500, lineHeight: 1.4, letterSpacing: "-0.01em", marginBottom: 10 }}>
                  {ex.pb.headline}
                </div>
              )}

              {/* Then the three or four points that carry it. */}
              {ex.pb.keyPoints?.length > 0 && (
                <ul style={{ margin: "0 0 12px", paddingLeft: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
                  {ex.pb.keyPoints.map((k, i) => (
                    <li key={i} style={{ display: "flex", gap: 8, fontSize: 13, lineHeight: 1.55 }}>
                      <span aria-hidden="true" style={{ color: T.amber, flexShrink: 0, fontWeight: 700 }}>—</span>
                      <span>{k}</span>
                    </li>
                  ))}
                </ul>
              )}

              {/* Detail underneath, for whoever wants it. */}
              <div style={{ fontSize: 12.5, lineHeight: 1.65, color: T.inkSoft, marginBottom: 10 }}>{ex.pb.finding}</div>
              <div style={{ ...rowsHead(), color: T.amber, marginBottom: 3 }}>Proposed</div>
              <div style={{ fontSize: 12.5, lineHeight: 1.6, fontWeight: 600 }}>{ex.pb.proposed}</div>
              {ex.pb.evidence?.length > 0 && (
                <ul style={{ margin: "8px 0 0", paddingLeft: 18, display: "flex", flexDirection: "column", gap: 3 }}>
                  {ex.pb.evidence.map((e, i) => (
                    <li key={i} style={{ fontSize: 11.5, lineHeight: 1.5, color: T.inkSoft }}>
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}>{e.source}</span> — {e.detail}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {checkerDone && checker && (
            <div className="fade" style={{ background: checker.verdict === "verified" ? T.greenBg : T.redBg, border: `1px solid ${checker.verdict === "verified" ? T.green : T.red}33`, borderRadius: 8, padding: 10 }}>
              <div style={{ ...rowsHead(), color: checker.verdict === "verified" ? T.green : T.red, marginBottom: 4 }}>
                Checker review — {checker.raw}{checker.clauses?.length ? ` · policy ${checker.clauses.join(", ")}` : ""}
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.6 }}>{checker.note}</div>
              {checker.recheck && (
                <div style={{ fontSize: 11.5, lineHeight: 1.55, color: T.inkSoft, marginTop: 6, fontFamily: "var(--font-mono)" }}>
                  Re-computed: {checker.recheck}
                </div>
              )}
            </div>
          )}

          {stage === "review" && checkerDone && !decision && (
            <div className="fade" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: T.inkSoft }}>Your decision:</span>
              <button className="btn btn-sm" onClick={() => onDecide(ex.id, "approved")} style={{ border: `1px solid ${T.green}`, color: T.green, background: "transparent" }}>Approve resolution</button>
              <button className="btn btn-sm" onClick={() => onDecide(ex.id, "escalated")} style={{ border: `1px solid ${T.red}`, color: T.red, background: "transparent" }}>Escalate to nostro control</button>
              {checker?.verdict === "escalate" && <span style={{ fontSize: 11.5, color: T.red, fontStyle: "italic" }}>Checker recommends escalation</span>}
            </div>
          )}
          {narrativeReady && <div style={{ fontSize: 11.5, color: T.steel, fontFamily: "var(--font-mono)" }}>Narrative drafted — see section E.</div>}
        </div>
      )}
    </div>
  );
}
