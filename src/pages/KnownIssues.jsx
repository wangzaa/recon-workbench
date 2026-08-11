import React, { useEffect, useState } from "react";
import { THEME as T } from "../data/theme.js";

/**
 * Known Issues page — reads data/known_issues.log (served at /known_issues.log)
 * and renders it, plus any entries appended by the Scribe during this run.
 * Log format: ISO-DATE | ID | STATUS | TITLE | DETAIL | SOURCE
 */
export default function KnownIssuesPage({ newIssues = [], onBack }) {
  const [entries, setEntries] = useState([]);
  const [raw, setRaw] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetch("/known_issues.log")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((text) => {
        setRaw(text);
        const parsed = text
          .split("\n")
          .filter((l) => l.trim() && !l.startsWith("#"))
          .map((l) => {
            const [date, id, status, title, detail, source] = l.split("|").map((s) => s.trim());
            return { date, id, status, title, detail, source };
          });
        setEntries(parsed);
      })
      .catch((e) => setError("Could not read known_issues.log — run via `npm run dev` so data/ is served. " + e.message));
  }, []);

  const all = [
    ...entries,
    ...newIssues.map((ki) => ({
      date: ki.added,
      id: ki.id,
      status: ki.status || "PENDING-OPS-SIGNOFF",
      title: ki.title,
      detail: ki.detail,
      source: ki.source,
      isNew: true,
    })),
  ];

  return (
    <div style={{ padding: 24, maxWidth: 900, margin: "0 auto", fontFamily: "'IBM Plex Sans', sans-serif" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap", marginBottom: 6 }}>
        <h2 style={{ fontFamily: "'Archivo', sans-serif", fontSize: 20, fontWeight: 800, margin: 0, color: T.ink, letterSpacing: "-0.02em" }}>
          Known issues log — persistent memory
        </h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={() => setShowRaw((s) => !s)} style={btn()}>
            {showRaw ? "Structured view" : "View raw log file"}
          </button>
          <button onClick={onBack} style={btn()}>← Back to dashboard</button>
        </div>
      </div>
      <p style={{ fontSize: 13, color: T.inkSoft, marginTop: 0, marginBottom: 18, lineHeight: 1.6 }}>
        Source file: <code style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, background: "#EEF2F6", padding: "1px 5px", borderRadius: 4 }}>data/known_issues.log</code> — append-only.
        Standing rules here are loaded by the Matcher at the start of every run and cited by the Investigator when they explain a break.
        New rules are appended by the Scribe only after Checker verification and human approval.
      </p>

      {error && <div style={{ fontSize: 13, color: T.red, marginBottom: 14 }}>{error}</div>}

      {showRaw ? (
        <pre style={{ background: "#13253B", color: "#D7E3F0", borderRadius: 10, padding: 16, fontSize: 11.5, lineHeight: 1.7, overflowX: "auto", fontFamily: "'IBM Plex Mono', monospace" }}>
          {raw}
          {newIssues.map((ki) => `\n${new Date().toISOString()} | ${ki.id} | PENDING-OPS-SIGNOFF | ${ki.title} | ${ki.detail} | ${ki.source}`).join("")}
        </pre>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {all.map((e) => (
            <div key={e.id} style={{ background: e.isNew ? T.purpleBg : "#fff", border: `1px solid ${e.isNew ? T.purple : T.line}`, borderRadius: 10, padding: 14 }}>
              <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap", marginBottom: 6 }}>
                <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 12, fontWeight: 700, color: e.isNew ? T.purple : T.ink }}>{e.id}</span>
                <span style={{ fontSize: 13.5, fontWeight: 600, color: T.ink, flex: 1, minWidth: 200 }}>{e.title}</span>
                <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, fontWeight: 600, letterSpacing: "0.06em", color: e.status === "CONFIRMED" ? T.green : T.amber, background: e.status === "CONFIRMED" ? T.greenBg : T.amberBg, border: `1px solid ${e.status === "CONFIRMED" ? T.green : T.amber}33`, borderRadius: 4, padding: "2px 7px" }}>
                  {e.status}
                </span>
                {e.isNew && (
                  <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10, fontWeight: 600, color: T.purple, background: "#fff", border: `1px solid ${T.purple}55`, borderRadius: 4, padding: "2px 7px" }}>
                    ADDED THIS RUN
                  </span>
                )}
              </div>
              <p style={{ fontSize: 13, lineHeight: 1.6, color: T.inkSoft, margin: "0 0 6px" }}>{e.detail}</p>
              <div style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 10.5, color: T.steel }}>
                {e.date} · {e.source}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function btn() {
  return {
    fontFamily: "'IBM Plex Sans', sans-serif",
    fontSize: 12.5,
    fontWeight: 600,
    color: T.ink,
    background: "#fff",
    border: `1px solid ${T.line}`,
    borderRadius: 7,
    padding: "7px 13px",
    cursor: "pointer",
  };
}
