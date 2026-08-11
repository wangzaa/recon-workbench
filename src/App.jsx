import React, { useState, useRef, useEffect, useCallback } from "react";
import * as XLSX from "xlsx";
import { runMatcher } from "./engine/matcher.js";
import { THEME as T, AGENTS, SEVERITY, EXCEPTION_TITLES, fmt, fmtSigned } from "./data/theme.js";
import { runAgent, checkHealth } from "./api/agents.js";
import { investigatorPrompt, checkerPrompt, scribePrompt } from "./api/prompts.js";
import KnownIssuesPage from "./pages/KnownIssues.jsx";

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

/* ================================================================ */

export default function App() {
  const [page, setPage] = useState("dashboard"); // dashboard | known-issues
  // stages: idle → matching → investigating → review → drafting → complete
  const [stage, setStage] = useState("idle");
  const [files, setFiles] = useState({ ledger: null, statement: null });
  const [rows, setRows] = useState({ ledger: [], statement: [] });
  const [dragOver, setDragOver] = useState(null);
  const [parseError, setParseError] = useState(null);

  const [log, setLog] = useState([]);
  const [activeAgent, setActiveAgent] = useState(null);
  const [matchResult, setMatchResult] = useState(null); // { matched, exceptions, trace }
  const [matchedCount, setMatchedCount] = useState(0);
  const [exceptions, setExceptions] = useState([]); // matcher groups + live agent output
  const [revealed, setRevealed] = useState([]);
  const [invProgress, setInvProgress] = useState({});
  const [checkerDone, setCheckerDone] = useState({});
  const [decisions, setDecisions] = useState({});
  const [narratives, setNarratives] = useState([]);
  const [newIssues, setNewIssues] = useState([]); // appended KI entries this run
  const [expanded, setExpanded] = useState(null);
  const [inspectFilter, setInspectFilter] = useState("all"); // all | matched | exception
  const [runError, setRunError] = useState(null);   // set when a live agent call fails; the run stops
  const [health, setHealth] = useState(null);       // is the agent API configured?

  const logRef = useRef(null);
  const runningRef = useRef(false);

  const pushLog = useCallback((agent, text, type = "thought") => {
    setLog((l) => [...l, { agent, text, type, ts: new Date().toLocaleTimeString("en-GB", { hour12: false }) }]);
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  useEffect(() => {
    checkHealth().then(setHealth);
  }, []);

  /* ---------- file handling: parses REAL xlsx ---------- */
  const handleFile = async (slot, fileList) => {
    const f = fileList && fileList[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const parsed = await parseWorkbook(buf, slot);
      setRows((r) => ({ ...r, [slot]: parsed }));
      setFiles((prev) => ({ ...prev, [slot]: f.name }));
      setParseError(null);
    } catch (e) {
      setParseError(`Could not parse ${f.name}: ${e.message}`);
    }
  };

  const loadSample = async () => {
    try {
      const [lRes, sRes] = await Promise.all([fetch("/internal_ledger.xlsx"), fetch("/statement_mt940.xlsx")]);
      const [lBuf, sBuf] = await Promise.all([lRes.arrayBuffer(), sRes.arrayBuffer()]);
      setRows({ ledger: await parseWorkbook(lBuf, "ledger"), statement: await parseWorkbook(sBuf, "statement") });
      setFiles({ ledger: "internal_ledger.xlsx", statement: "statement_mt940.xlsx" });
      setParseError(null);
    } catch (e) {
      setParseError("Could not load sample files from /data. Run via `npm run dev` so they are served. " + e.message);
    }
  };

  const bothLoaded = files.ledger && files.statement && rows.ledger.length && rows.statement.length;

  /* ---------- streaming helpers ---------- */

  // Buffers streamed thinking/text and flushes it into the activity log a
  // sentence at a time, so the chain of thought reads rather than stutters.
  const makeSink = useCallback(
    (agentKey, onLine) => {
      let buf = "";
      const emitLine = (chunk) => {
        if (!chunk) return;
        pushLog(agentKey, chunk, "thought");
        onLine && onLine(chunk);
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

  const addStep = useCallback((id, line) => {
    setExceptions((list) =>
      list.map((e) => (e.id === id ? { ...e, pb: { ...e.pb, investigation: [...e.pb.investigation, line] } } : e))
    );
    setInvProgress((p) => ({ ...p, [id]: (p[id] || 0) + 1 }));
  }, []);

  /** Wire one agent run's event stream into the log and the exception card. */
  const streamAgent = useCallback(
    async (agentKey, exId, prompt) => {
      const sink = makeSink(agentKey, exId ? (line) => addStep(exId, line) : null);
      try {
        return await runAgent(agentKey, prompt, (ev) => {
          if (ev.t === "thinking" || ev.t === "text") {
            sink.push(ev.text);
          } else if (ev.t === "turn_end") {
            sink.end();
          } else if (ev.t === "tool_call") {
            sink.end();
            const args = Object.entries(ev.input)
              .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
              .join(", ");
            const line = `Tool call → ${ev.name}(${args})`;
            pushLog(agentKey, line, ev.name.startsWith("memory") ? "memory" : "tool");
            if (exId) addStep(exId, line);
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
        });
      } finally {
        sink.end();
      }
    },
    [makeSink, addStep, pushLog]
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
    runningRef.current = true;
    setRunError(null);

    setStage("matching");
    setActiveAgent("matcher");
    pushLog("matcher", "Run started. Executing src/engine/matcher.js against the two uploaded files.", "action");
    pushLog("matcher", `Parsing ${files.ledger} (${rows.ledger.length} rows) and ${files.statement} (${rows.statement.length} rows)…`, "action");
    await sleep(500);

    // REAL deterministic run — plain code, no model involved.
    const result = runMatcher(rows.ledger, rows.statement);
    setMatchResult(result);

    for (const line of result.trace) {
      pushLog("matcher", line, line.startsWith("Pass") || line.startsWith("Complete") ? "result" : "action");
      await sleep(320);
    }
    for (let i = 1; i <= result.matched.length; i++) {
      setMatchedCount(i);
      await sleep(60);
    }

    const enriched = result.exceptions.map((ex, i) => ({
      ...ex,
      id: `BRK-${i + 1}`,
      pb: {
        title: EXCEPTION_TITLES[ex.type] || "Exception",
        investigation: [],
        finding: null,
        proposed: null,
        checker: null,
        narrative: null,
        newKnownIssue: null,
      },
    }));
    setExceptions(enriched);

    pushLog("matcher", `Handing ${enriched.length} exception groups to Investigator.`, "handoff");
    await sleep(400);

    /* Investigator — live, one agent run per exception */
    setStage("investigating");
    setActiveAgent("investigator");
    pushLog("investigator", `Received ${enriched.length} exception groups. Working each one with tools. (Spec: agents/investigator/SKILL.md)`, "action");

    const findings = {};
    for (const ex of enriched) {
      setRevealed((r) => [...r, ex.id]);
      pushLog("investigator", `Opening ${ex.id} — ${ex.pb.title}`, "action");
      try {
        const finding = await streamAgent("investigator", ex.id, investigatorPrompt(ex, rows));
        findings[ex.id] = finding;
        patchEx(ex.id, {
          finding: finding.finding,
          proposed: finding.proposed_action,
          classification: finding.classification,
          confidence: finding.confidence,
          evidence: finding.evidence,
          newPattern: finding.new_pattern || null,
        });
        pushLog("investigator", `${ex.id} → ${finding.classification} (confidence: ${finding.confidence})`, "result");
      } catch (err) {
        failRun("investigator", err);
        return;
      }
    }
    pushLog("investigator", "All breaks investigated with tool-verified evidence. Handing off to Checker.", "handoff");

    /* Checker — live, independent context per exception */
    setActiveAgent("checker");
    pushLog("checker", "Independent four-eyes review. Re-verifying arithmetic and testing every proposal against policy. (Spec: agents/checker/SKILL.md)", "action");

    let nEsc = 0;
    for (const ex of enriched) {
      try {
        const verdict = await streamAgent("checker", null, checkerPrompt(ex, rows, findings[ex.id]));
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
        failRun("checker", err);
        return;
      }
    }

    pushLog("checker", `Review complete: ${enriched.length - nEsc} approve-ready, ${nEsc} escalated. Awaiting human decisions.`, "handoff");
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
    runningRef.current = true;
    setRunError(null);
    setStage("drafting");
    setActiveAgent("scribe");
    pushLog("scribe", "Drafting audit-ready resolution narratives. (Spec: agents/scribe/SKILL.md)", "action");

    for (const ex of exceptions) {
      try {
        const out = await streamAgent("scribe", null, scribePrompt(ex, rows, decisions[ex.id]));
        patchEx(ex.id, { narrative: out.narrative });
        setNarratives((n) => [...n, ex.id]);
        pushLog("scribe", `Narrative drafted for ${ex.id} (${ex.pb.title})`, "result");

        const written = (out.memory_written || "none").trim();
        if (written && written.toLowerCase() !== "none") {
          setNewIssues((k) => [...k, { id: written, added: new Date().toISOString().slice(0, 10) }]);
          pushLog("scribe", `Persistent memory updated: ${written} written to data/known_issues.log`, "memory");
        }
      } catch (err) {
        failRun("scribe", err);
        return;
      }
    }

    pushLog("scribe", "Run complete. Pack ready for sign-off and archive.", "handoff");
    setActiveAgent(null);
    setStage("complete");
    runningRef.current = false;
  };

  const reset = () => {
    setStage("idle"); setFiles({ ledger: null, statement: null }); setRows({ ledger: [], statement: [] });
    setLog([]); setActiveAgent(null); setMatchResult(null); setMatchedCount(0);
    setExceptions([]); setRevealed([]); setInvProgress({}); setCheckerDone({});
    setDecisions({}); setNarratives([]); setNewIssues([]); setExpanded(null); setParseError(null); setRunError(null);
  };

  /* ---------- row status index for inspection table ---------- */
  const rowStatus = {};
  if (matchResult) {
    matchResult.matched.forEach((m) => { rowStatus[m.ledger] = { s: "matched", with: m.stmt, pass: m.pass }; rowStatus[m.stmt] = { s: "matched", with: m.ledger, pass: m.pass }; });
    exceptions.forEach((ex) => {
      [...ex.ledgerRows, ...ex.stmtRows].forEach((id) => { rowStatus[id] = { s: "exception", brk: ex.id, type: ex.type }; });
    });
  }

  /* ================= render ================= */
  return (
    <div style={{ fontFamily: "'IBM Plex Sans', sans-serif", background: T.paper, minHeight: "100vh", color: T.ink }}>
      <style>{`
        * { box-sizing: border-box; } body { margin: 0; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes fadeUp { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
        .fade { animation: fadeUp 0.35s ease both; }
        @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
        button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid ${T.blue}; outline-offset: 2px; }
        table { border-collapse: collapse; }
      `}</style>

      {/* ---------- Header ---------- */}
      <header style={{ background: T.ink, color: "#fff", padding: "14px 24px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
        <h1 style={{ fontFamily: "'Archivo', sans-serif", fontSize: 21, fontWeight: 800, margin: 0, letterSpacing: "-0.02em" }}>
          Start-of-Day Reconciliation
        </h1>
        {stage !== "idle" && page === "dashboard" && (
          <button onClick={reset} style={{ fontSize: 12.5, fontWeight: 600, color: "#fff", background: "transparent", border: "1px solid #ffffff44", borderRadius: 6, padding: "6px 12px", cursor: "pointer", fontFamily: "inherit" }}>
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
        {newIssues.length > 0 && page === "dashboard" && (
          <span style={{ marginLeft: 6, fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, color: T.purple, background: T.purpleBg, border: `1px solid ${T.purple}33`, borderRadius: 4, padding: "1px 6px" }}>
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
      ) : (
        <div style={{ display: "flex", gap: 20, padding: 20, alignItems: "flex-start", flexWrap: "wrap" }}>

          {/* ================= LEFT SIDEBAR: agents + activity ================= */}
          <aside style={{ flex: "0 1 340px", minWidth: 290, display: "flex", flexDirection: "column", gap: 16, position: "sticky", top: 16 }}>
            <section style={panel()}>
              <SectionTitle title="Agents on this run" />
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {Object.entries(AGENTS).map(([key, a]) => (
                  <div key={key} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 8, border: `1px solid ${activeAgent === key ? a.color : T.line}`, background: activeAgent === key ? a.bg : "transparent", transition: "all 0.2s ease" }}>
                    <span style={{ width: 8, height: 8, borderRadius: "50%", background: activeAgent === key ? a.color : T.line, flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>{a.name}</div>
                      <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, color: T.steel }}>{a.kind}</div>
                      <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 9.5, color: T.steel, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.skill}</div>
                    </div>
                    {activeAgent === key && <Spinner color={a.color} />}
                  </div>
                ))}
              </div>
            </section>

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

            {/* (a) Upload */}
            <section style={panel()}>
              <SectionTitle step="A" title="Load today's files"
                right={stage === "idle" && <button onClick={loadSample} style={ghostBtn()}>Use sample files</button>} />
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                {[
                  { slot: "ledger", label: "Internal ledger", hint: "data/internal_ledger.xlsx" },
                  { slot: "statement", label: "Correspondent statement (MT940)", hint: "data/statement_mt940.xlsx" },
                ].map(({ slot, label, hint }) => (
                  <div key={slot}
                    onDragOver={(e) => { e.preventDefault(); setDragOver(slot); }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={(e) => { e.preventDefault(); setDragOver(null); handleFile(slot, e.dataTransfer.files); }}
                    style={{ flex: "1 1 240px", border: `1.5px dashed ${dragOver === slot ? T.blue : files[slot] ? T.green : T.line}`, background: files[slot] ? T.greenBg : dragOver === slot ? T.blueBg : "#FBFCFE", borderRadius: 8, padding: 16, textAlign: "center", transition: "all 0.15s ease" }}>
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{label}</div>
                    {files[slot] ? (
                      <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, color: T.green, fontWeight: 600 }}>
                        ✓ {files[slot]} · {rows[slot].length} rows parsed
                      </div>
                    ) : (
                      <>
                        <div style={{ fontSize: 12, color: T.inkSoft, marginBottom: 8 }}>Drag & drop .xlsx here, or</div>
                        <label style={{ ...ghostBtn(), display: "inline-block", cursor: "pointer" }}>
                          Browse…
                          <input type="file" accept=".xlsx,.xls,.csv" style={{ display: "none" }} onChange={(e) => handleFile(slot, e.target.files)} />
                        </label>
                        <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, color: T.steel, marginTop: 8 }}>{hint}</div>
                      </>
                    )}
                  </div>
                ))}
              </div>
              {parseError && <div style={{ marginTop: 10, fontSize: 12.5, color: T.red }}>{parseError}</div>}
              {bothLoaded && stage === "idle" && (
                <div className="fade" style={{ marginTop: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <button
                    onClick={runPipeline}
                    disabled={!health?.live}
                    style={{ ...primaryBtn(), opacity: health?.live ? 1 : 0.45, cursor: health?.live ? "pointer" : "not-allowed" }}
                  >
                    Run start-of-day reconciliation
                  </button>
                  {health?.live && (
                    <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, color: T.steel }}>
                      agents live · {health.model}
                    </span>
                  )}
                </div>
              )}
            </section>

            {/* (b) Dashboard */}
            {stage !== "idle" && (
              <section className="fade" style={panel()}>
                <SectionTitle step="B" title="Run dashboard" />
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <Metric label="Ledger entries" value={rows.ledger.length} />
                  <Metric label="Statement lines" value={rows.statement.length} />
                  <Metric label="Auto-matched" value={matchedCount} accent={T.green} sub={rows.ledger.length ? `${Math.round((matchedCount / rows.ledger.length) * 100)}% of ledger` : ""} live={stage === "matching"} />
                  <Metric label="Exceptions raised" value={revealed.length} accent={revealed.length ? T.amber : T.steel} />
                  <Metric label="Reviewed (HITL)" value={Object.keys(decisions).length} accent={allDecided ? T.green : T.blue} sub={`of ${exceptions.length || "—"}`} />
                  <Metric label="Run status" small accent={stage === "complete" ? T.green : T.blue} live={["matching", "investigating", "drafting"].includes(stage)}
                    value={stage === "matching" ? "Matching" : stage === "investigating" ? "Investigating" : stage === "review" ? "Human review" : stage === "drafting" ? "Drafting" : "Complete"} />
                </div>
              </section>
            )}

            {/* (f) Row-by-row inspection */}
            {matchResult && (
              <section className="fade" style={panel()}>
                <SectionTitle step="C" title="Row-by-row inspection"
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
                  <InspectTable title={`Internal ledger — ${files.ledger}`} head={["ID", "Ref", "Description", "USD", "Status"]}
                    rows={rows.ledger.filter((r) => filterRow(rowStatus[r.id], inspectFilter))
                      .map((r) => [r.id, r.ref, r.desc, fmtSigned(r.amt), rowStatus[r.id]])} />
                  <InspectTable title={`Statement — ${files.statement}`} head={["Line", "Code", "Narrative", "USD", "Status"]}
                    rows={rows.statement.filter((r) => filterRow(rowStatus[r.id], inspectFilter))
                      .map((r) => [r.id, r.code, r.narrative, fmtSigned(r.amt), rowStatus[r.id]])} />
                </div>
              </section>
            )}

            {/* (e) Exceptions & investigation */}
            {revealed.length > 0 && (
              <section className="fade" style={panel()}>
                <SectionTitle step="D" title="Exceptions & investigation"
                  right={<span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11.5, color: T.steel }}>{revealed.length} of {exceptions.length} groups</span>} />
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
                    <strong>Human review required.</strong> Approve or escalate each break. Checker escalations are flagged in red.
                  </div>
                )}
                {stage === "review" && allDecided && (
                  <div className="fade" style={{ marginTop: 12 }}>
                    <button onClick={draftNarratives} style={primaryBtn()}>Draft resolution narratives →</button>
                  </div>
                )}
              </section>
            )}

            {/* (h) Narratives */}
            {narratives.length > 0 && (
              <section className="fade" style={panel()}>
                <SectionTitle step="E" title="Resolution narratives — audit-ready"
                  right={<Chip color={AGENTS.scribe.color} bg={AGENTS.scribe.bg}>Scribe</Chip>} />
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {exceptions.filter((e) => narratives.includes(e.id)).map((ex) => (
                    <div key={ex.id} className="fade" style={{ border: `1px solid ${T.line}`, borderRadius: 8, overflow: "hidden" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", background: "#FBFCFE", borderBottom: `1px solid ${T.line}` }}>
                        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, fontWeight: 600 }}>{ex.id}</span>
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
  return { background: T.panel, border: `1px solid ${T.line}`, borderRadius: 10, padding: 16, boxShadow: "0 1px 2px rgba(19,37,59,0.04)" };
}
function primaryBtn() {
  return { fontFamily: "inherit", fontSize: 13.5, fontWeight: 600, color: "#fff", background: T.ink, border: "none", borderRadius: 7, padding: "10px 18px", cursor: "pointer" };
}
function ghostBtn() {
  return { fontFamily: "inherit", fontSize: 12.5, fontWeight: 600, color: T.ink, background: "#fff", border: `1px solid ${T.line}`, borderRadius: 7, padding: "7px 13px", cursor: "pointer" };
}

function SectionTitle({ step, title, right }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
        {step && <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, fontWeight: 600, color: T.steel, letterSpacing: "0.08em" }}>{step}</span>}
        <h2 style={{ fontFamily: "'Archivo', sans-serif", fontSize: 15.5, fontWeight: 700, margin: 0, letterSpacing: "-0.01em" }}>{title}</h2>
      </div>
      {right}
    </div>
  );
}

function Chip({ color, bg, children }) {
  return (
    <span style={{ display: "inline-block", fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color, background: bg, border: `1px solid ${color}33`, borderRadius: 4, padding: "2px 7px", whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

function Spinner({ color = T.blue, size = 14 }) {
  return <span style={{ display: "inline-block", width: size, height: size, border: `2px solid ${color}33`, borderTopColor: color, borderRadius: "50%", animation: "spin 0.8s linear infinite", flexShrink: 0 }} />;
}

function Metric({ label, value, sub, accent = T.ink, small, live }) {
  return (
    <div style={{ flex: "1 1 130px", minWidth: 120, border: `1px solid ${T.line}`, borderRadius: 8, padding: "10px 12px", background: "#FBFCFE" }}>
      <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", color: T.steel, marginBottom: 4, display: "flex", alignItems: "center", gap: 6 }}>
        {label} {live && <Spinner size={10} color={accent} />}
      </div>
      <div style={{ fontFamily: "'Archivo', sans-serif", fontSize: small ? 15 : 26, fontWeight: 800, color: accent, letterSpacing: "-0.02em", lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, color: T.steel, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function LogEntry({ entry }) {
  const a = AGENTS[entry.agent];
  const style =
    entry.type === "tool" ? { borderLeft: `3px solid ${T.blue}`, background: T.blueBg }
    : entry.type === "result" ? { borderLeft: `3px solid ${a.color}`, background: "#FBFCFE" }
    : entry.type === "handoff" ? { borderLeft: `3px solid ${T.ink}`, background: "#F1F4F8" }
    : entry.type === "escalate" ? { borderLeft: `3px solid ${T.red}`, background: T.redBg }
    : entry.type === "human" ? { borderLeft: `3px solid ${T.green}`, background: T.greenBg }
    : entry.type === "memory" ? { borderLeft: `3px solid ${T.purple}`, background: T.purpleBg }
    : { borderLeft: `3px solid ${T.line}`, background: "transparent" };
  return (
    <div className="fade" style={{ ...style, borderRadius: 6, padding: "6px 9px" }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 2, flexWrap: "wrap" }}>
        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, fontWeight: 600, color: a.color, textTransform: "uppercase", letterSpacing: "0.06em" }}>{a.name}</span>
        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 9.5, color: T.steel }}>{entry.ts}</span>
        {entry.type === "tool" && <Chip color={T.blue} bg="#fff">tool call</Chip>}
        {entry.type === "memory" && <Chip color={T.purple} bg="#fff">memory</Chip>}
      </div>
      <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>{entry.text}</div>
    </div>
  );
}

function InspectTable({ title, head, rows }) {
  return (
    <div style={{ flex: "1 1 300px", minWidth: 290, border: `1px solid ${T.line}`, borderRadius: 8, overflow: "hidden" }}>
      <div style={{ padding: "8px 10px", background: "#F1F4F8", fontSize: 12, fontWeight: 600, borderBottom: `1px solid ${T.line}` }}>{title}</div>
      <div style={{ maxHeight: 280, overflowY: "auto" }}>
        <table style={{ width: "100%", fontSize: 11 }}>
          <thead>
            <tr>{head.map((h) => (
              <th key={h} style={{ position: "sticky", top: 0, background: "#fff", textAlign: h === "USD" ? "right" : "left", padding: "5px 8px", fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600, fontSize: 10, color: T.steel, borderBottom: `1px solid ${T.line}`, zIndex: 1 }}>{h}</th>
            ))}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const status = r[r.length - 1];
              return (
                <tr key={i} style={{ background: status?.s === "exception" ? T.redBg + "66" : "transparent" }}>
                  {r.slice(0, -1).map((c, j) => (
                    <td key={j} style={{ padding: "4px 8px", fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, borderBottom: `1px solid ${T.line}66`, textAlign: j === r.length - 3 ? "right" : "left", whiteSpace: j === r.length - 3 ? "nowrap" : "normal" }}>{c}</td>
                  ))}
                  <td style={{ padding: "4px 8px", borderBottom: `1px solid ${T.line}66` }}>
                    {status ? (
                      status.s === "matched"
                        ? <Chip color={T.green} bg={T.greenBg}>✓ P{status.pass}</Chip>
                        : <Chip color={T.red} bg={T.redBg}>{status.brk}</Chip>
                    ) : <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, color: T.steel }}>—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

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
  return { padding: "4px 8px", fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, borderBottom: `1px solid ${T.line}66` };
}
function rowsHead() {
  return { fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase", color: T.steel, marginBottom: 5 };
}

function ExceptionCard({ ex, rows, checkerDone, decision, stage, expanded, onToggle, onDecide, narrativeReady }) {
  const sev = SEVERITY[ex.type] || SEVERITY.STATEMENT_ONLY;
  const ledgerRows = rows.ledger.filter((r) => ex.ledgerRows.includes(r.id));
  const stmtRows = rows.statement.filter((r) => ex.stmtRows.includes(r.id));
  const invDone = Boolean(ex.pb.finding);
  const investigating = !invDone && ex.pb.investigation.length > 0;
  const checker = ex.pb.checker;

  return (
    <div className="fade" style={{ border: `1px solid ${expanded ? T.inkSoft : T.line}`, borderRadius: 8, overflow: "hidden", background: "#fff" }}>
      <button onClick={onToggle} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: "#FBFCFE", border: "none", borderBottom: expanded ? `1px solid ${T.line}` : "none", cursor: "pointer", textAlign: "left", fontFamily: "inherit", flexWrap: "wrap" }}>
        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, fontWeight: 600 }}>{ex.id}</span>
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
        <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, color: T.steel }}>{expanded ? "▾" : "▸"}</span>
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

          {ex.pb.investigation.length > 0 && (
            <div>
              <div style={rowsHead()}>Investigator — working steps (live)</div>
              <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 4 }}>
                {ex.pb.investigation.map((s, i) => (
                  <li key={i} className="fade" style={{ fontSize: 12.5, lineHeight: 1.55, color: s.startsWith("Tool call") ? T.blue : s.startsWith("Conclusion") ? T.ink : T.inkSoft, fontWeight: s.startsWith("Conclusion") ? 600 : 400 }}>{s}</li>
                ))}
              </ol>
            </div>
          )}

          {invDone && (
            <div className="fade" style={{ background: T.amberBg, border: `1px solid ${T.amber}33`, borderRadius: 8, padding: 10 }}>
              <div style={{ ...rowsHead(), color: T.amber, marginBottom: 4 }}>
                Finding & proposed resolution — {ex.pb.classification} · confidence {ex.pb.confidence}
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.6, marginBottom: 6 }}>{ex.pb.finding}</div>
              <div style={{ fontSize: 12.5, lineHeight: 1.6, fontWeight: 600 }}>{ex.pb.proposed}</div>
              {ex.pb.evidence?.length > 0 && (
                <ul style={{ margin: "8px 0 0", paddingLeft: 18, display: "flex", flexDirection: "column", gap: 3 }}>
                  {ex.pb.evidence.map((e, i) => (
                    <li key={i} style={{ fontSize: 11.5, lineHeight: 1.5, color: T.inkSoft }}>
                      <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5 }}>{e.source}</span> — {e.detail}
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
                <div style={{ fontSize: 11.5, lineHeight: 1.55, color: T.inkSoft, marginTop: 6, fontFamily: "'IBM Plex Mono', monospace" }}>
                  Re-computed: {checker.recheck}
                </div>
              )}
            </div>
          )}

          {stage === "review" && checkerDone && !decision && (
            <div className="fade" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: T.inkSoft }}>Your decision:</span>
              <button onClick={() => onDecide(ex.id, "approved")} style={{ ...ghostBtn(), borderColor: T.green, color: T.green }}>Approve resolution</button>
              <button onClick={() => onDecide(ex.id, "escalated")} style={{ ...ghostBtn(), borderColor: T.red, color: T.red }}>Escalate to nostro control</button>
              {checker?.verdict === "escalate" && <span style={{ fontSize: 11.5, color: T.red, fontStyle: "italic" }}>Checker recommends escalation</span>}
            </div>
          )}
          {narrativeReady && <div style={{ fontSize: 11.5, color: T.steel, fontFamily: "'IBM Plex Mono', monospace" }}>Narrative drafted — see section E.</div>}
        </div>
      )}
    </div>
  );
}
