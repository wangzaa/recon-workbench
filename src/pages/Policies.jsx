import React, { useEffect, useState } from "react";
import { THEME as T } from "../data/theme.js";

/**
 * Policies page — renders data/fixtures/policy.json (served at /fixtures/policy.json).
 *
 * This is the same document the Checker reads through its policy_lookup tool,
 * so a clause cited in a verdict can be read here in full. Nothing is
 * duplicated: one file, two readers.
 */
export default function PoliciesPage({ citedClauses = [], onBack }) {
  const [policy, setPolicy] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetch("/fixtures/policy.json")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(setPolicy)
      .catch((e) => setError("Could not read policy.json — run via `npm run dev` so data/ is served. " + e.message));
  }, []);

  const cited = new Set(citedClauses);

  return (
    <div style={{ padding: "28px 24px 48px", maxWidth: 860 }}>
      <button className="btn btn-outline btn-sm" onClick={onBack} style={{ marginBottom: 20 }}>
        Back to dashboard
      </button>

      {error && <div style={{ color: T.red, fontSize: 13 }}>{error}</div>}

      {policy && (
        <>
          <h1 style={{ fontFamily: "var(--font-serif)", fontSize: 30, fontWeight: 500, margin: "0 0 6px", letterSpacing: "-0.02em" }}>
            {policy.title}
          </h1>
          <div style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: T.steel, marginBottom: 16 }}>
            version {policy.version} · owner {policy.owner} · effective {policy.effective}
          </div>
          <p style={{ fontSize: 14, lineHeight: 1.65, color: T.inkSoft, margin: "0 0 8px", maxWidth: 620 }}>{policy.scope}</p>
          <p style={{ fontSize: 12.5, lineHeight: 1.6, color: T.steel, margin: "0 0 26px", maxWidth: 620 }}>
            This is the document the Checker reads through its <code style={{ fontFamily: "var(--font-mono)" }}>policy_lookup</code> tool.
            Clauses it referenced on this run are highlighted — including any it considered and ruled out.
          </p>

          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {policy.clauses.map((c) => {
              const hit = cited.has(c.clause);
              return (
                <section
                  key={c.clause}
                  style={{
                    background: hit ? T.blueBg : T.panel,
                    border: `1px solid ${hit ? T.blue + "55" : T.line}`,
                    borderRadius: 14,
                    padding: 18,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6, flexWrap: "wrap" }}>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600, color: hit ? T.blue : T.steel }}>{c.clause}</span>
                    <h2 style={{ fontFamily: "var(--font-serif)", fontSize: 17, fontWeight: 500, margin: 0 }}>{c.title}</h2>
                    {hit && (
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color: T.blue, border: `1px solid ${T.blue}55`, borderRadius: 9999, padding: "2px 8px" }}>
                        referenced this run
                      </span>
                    )}
                  </div>
                  <p style={{ fontSize: 13.5, lineHeight: 1.7, margin: 0, color: T.ink }}>{c.text}</p>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
