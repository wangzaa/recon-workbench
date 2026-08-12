/**
 * plugin.js — Vite dev-server middleware exposing the agents over SSE.
 *
 * This runs in the Node process, not the browser. ANTHROPIC_API_KEY is read
 * here and never leaves it: the browser talks to /api/agent/<name> and gets
 * back a stream of events. Do NOT prefix the key with VITE_ — that would
 * inline it into the client bundle.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { runAgent, modelFor, AbortedError } from "./agents.js";

// Load the project-root .env first; agents/.env is also honoured as a fallback
// so a key dropped next to the SKILL.md files still works. Neither overrides a
// variable already present in the real environment.
const HERE = path.dirname(fileURLToPath(import.meta.url));
for (const p of [".env", "agents/.env"]) {
  dotenv.config({ path: path.resolve(HERE, "..", p) });
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 2_000_000) reject(new Error("Request body too large."));
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        reject(new Error("Request body was not valid JSON."));
      }
    });
    req.on("error", reject);
  });

export function agentApi() {
  return {
    name: "recon-agent-api",
    configureServer(server) {
      server.middlewares.use("/api/health", (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            live: Boolean(process.env.ANTHROPIC_API_KEY),
            model: modelFor("investigator"),
            detail: process.env.ANTHROPIC_API_KEY
              ? "Agent API ready."
              : "ANTHROPIC_API_KEY is not set. Copy .env.example to .env and add your key, then restart the dev server.",
          })
        );
      });

      server.middlewares.use("/api/agent", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          return res.end("POST only");
        }
        const agent = req.url.replace(/^\//, "").split("?")[0];

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const emit = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        // Watch the RESPONSE, not the request: in Node, `close` on an
        // IncomingMessage fires once the request body has been consumed, which
        // for a POST is immediately — listening there suppresses every event.
        let closed = false;
        const ac = new AbortController();
        res.on("close", () => {
          closed = true;
          ac.abort(); // stops the in-flight model call rather than paying it out
        });

        try {
          const { prompt } = await readBody(req);
          if (!prompt) throw new Error("No prompt supplied.");
          emit({ t: "start", agent, model: modelFor(agent) });
          const { result, usage_turns } = await runAgent({
            agent,
            userPrompt: prompt,
            signal: ac.signal,
            emit: (e) => {
              if (!closed) emit(e);
            },
          });
          emit({ t: "done", result, usage_turns });
        } catch (err) {
          if (err instanceof AbortedError || err?.name === "AbortError" || closed) {
            // Client hung up. Nothing to report — and nothing to report it to.
            console.log(`[agent:${agent}] aborted by client`);
          } else {
            // Fail loudly: the browser surfaces this in the agent activity log
            // and stops the run rather than quietly substituting scripted output.
            console.error(`[agent:${agent}]`, err);
            emit({ t: "error", message: err?.message || String(err) });
          }
        } finally {
          res.end();
        }
      });
    },
  };
}
