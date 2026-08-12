/**
 * agents.js — live Investigator / Checker / Scribe.
 *
 * Each agent's system prompt IS its agents/<name>/SKILL.md file, read from disk
 * at request time. Edit the skill file, restart nothing, re-run: behaviour changes.
 *
 * Each runs a real tool-use loop against server/tools.js and streams thinking,
 * text, tool calls and tool results back to the browser as SSE. The loop ends
 * when the agent calls its terminal tool (submit_finding / submit_verdict /
 * submit_narrative), which is also how we get structured output back.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { INVESTIGATOR_TOOLS, CHECKER_TOOLS, SCRIBE_TOOLS, runTool } from "./tools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5";

/** Thrown when the client disconnects mid-run. Not a failure — nobody is listening. */
export class AbortedError extends Error {
  constructor() {
    super("Run aborted by the client.");
    this.name = "AbortedError";
  }
}
const MAX_TURNS = 16;

const skill = (name) => fs.readFileSync(path.join(ROOT, "agents", name, "SKILL.md"), "utf8");

/**
 * The model an agent runs on comes from its SKILL.md frontmatter, so the spec
 * file is the source of truth. ANTHROPIC_MODEL overrides it globally; MODEL is
 * the last-resort default.
 */
const modelFor = (name) => {
  if (process.env.ANTHROPIC_MODEL) return process.env.ANTHROPIC_MODEL;
  try {
    const m = skill(name).match(/^model:\s*(\S+)\s*$/m);
    return m ? m[1] : MODEL;
  } catch {
    return MODEL; // unknown agent — runAgent will reject it a moment later
  }
};

/* ---------- terminal tools: how each agent hands back structured output ---------- */

const SUBMIT_FINDING = {
  name: "submit_finding",
  description:
    "Submit your completed investigation of this exception. Call this exactly once, as your final action, after you have gathered and verified your evidence. Do not call it before you have tool-verified every figure you intend to cite.",
  input_schema: {
    type: "object",
    properties: {
      classification: { type: "string", enum: ["INPUT_ERROR", "TIMING", "DUPLICATE_EXTERNAL", "CONSOLIDATION", "FEES", "UNKNOWN"] },
      confidence: { type: "string", enum: ["high", "medium", "low"] },
      headline: {
        type: "string",
        description: "The answer, in one sentence, stated first. What happened and who is at fault — not what you did to find out. A reviewer who reads only this line should already know the outcome.",
      },
      key_points: {
        type: "array",
        description: "Three or four points that carry the argument, each one sentence, most load-bearing first. Together they should justify the headline without the reader needing the detail below. State conclusions, not activities: 'The instruction archive holds one authorisation for USD 12,450.00' — never 'I checked the instruction archive'.",
        minItems: 3,
        maxItems: 4,
        items: { type: "string" },
      },
      finding: { type: "string", description: "Supporting detail beneath the key points: the evidence chain and anything that qualifies the conclusion. Two or three sentences. Do not repeat the headline." },
      proposed_action: { type: "string", description: "The resolution you propose. You never book anything — this is a proposal." },
      evidence: {
        type: "array",
        description: "Every piece of evidence you actually obtained from a tool call. One entry per call whose result you relied on.",
        items: {
          type: "object",
          properties: {
            source: { type: "string", description: "Tool name or document reference the evidence came from." },
            detail: { type: "string", description: "What it showed." },
          },
          required: ["source", "detail"],
        },
      },
      new_pattern: {
        type: "object",
        description: "Only include this if the break reveals a new, repeatable pattern worth writing to persistent memory. Omit otherwise.",
        properties: {
          title: { type: "string" },
          detail: { type: "string" },
        },
        required: ["title", "detail"],
      },
    },
    required: ["classification", "confidence", "headline", "key_points", "finding", "proposed_action", "evidence"],
  },
};

const SUBMIT_VERDICT = {
  name: "submit_verdict",
  description:
    "Submit your four-eyes verdict on the Investigator's proposal. Call this exactly once, as your final action, after you have independently re-verified the arithmetic and checked the proposal against policy.",
  input_schema: {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["VERIFIED", "ESCALATE", "REJECTED"] },
      note: { type: "string", description: "Your reasoning in one or two sentences, naming the specific policy clause where escalation applies or the specific defect where you reject." },
      policy_clauses: { type: "array", description: "Clause numbers you relied on, e.g. ['4.1'].", items: { type: "string" } },
      arithmetic_recheck: { type: "string", description: "What you recomputed and what you got. State plainly if a figure did not reproduce." },
    },
    required: ["verdict", "note", "policy_clauses", "arithmetic_recheck"],
  },
};

const SUBMIT_NARRATIVE = {
  name: "submit_narrative",
  description:
    "Submit the audit-ready resolution narrative for this break. Call this exactly once, as your final action. If the break warranted a new standing rule and the human approved it, call memory_write first.",
  input_schema: {
    type: "object",
    properties: {
      narrative: { type: "string", description: "One paragraph, audit register, no bullet points. An auditor reading it twelve months from now must be able to reconstruct what happened and why." },
      memory_written: { type: "string", description: "The KI identifier you wrote, or 'none' if no new standing rule was warranted." },
    },
    required: ["narrative", "memory_written"],
  },
};

/* ---------- agent configuration ---------- */

const AGENTS = {
  investigator: { tools: [...INVESTIGATOR_TOOLS, SUBMIT_FINDING], terminal: "submit_finding", effort: "high", skillFile: "investigator" },
  checker: { tools: [...CHECKER_TOOLS, SUBMIT_VERDICT], terminal: "submit_verdict", effort: "high", skillFile: "checker" },
  scribe: { tools: [...SCRIBE_TOOLS, SUBMIT_NARRATIVE], terminal: "submit_narrative", effort: "medium", skillFile: "scribe" },
};

const PREAMBLE = `You are running as a live agent inside a start-of-day nostro reconciliation cycle at a bank. Your specification follows; follow it exactly.

Operating rules for this run:
- Every figure you state must come from a calculator tool call. A number you did not compute is not evidence.
- Every factual claim must trace to a tool result. If a tool returns nothing, say so and lower your confidence rather than filling the gap.
- Work the break in front of you. Do not investigate exceptions you were not given.
- Be concise. A human reviewer reads every word, and this output appears on screen as you produce it.
- Never write meta-commentary about your own tooling or limitations into a deliverable. If a tool you need is missing, say so in your submission fields, not in the narrative.
- Finish by calling your submit tool exactly once. Do not end your turn without calling it.

--- YOUR SPECIFICATION ---

`;

/* ---------- the loop ---------- */

export async function runAgent({ agent, userPrompt, emit, signal }) {
  const cfg = AGENTS[agent];
  if (!cfg) throw new Error(`Unknown agent '${agent}'`);
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set. Create a .env file at the project root (see .env.example).");
  }

  const client = new Anthropic();
  const messages = [{ role: "user", content: userPrompt }];
  let submitted = null;
  let turns = 0;

  while (!submitted) {
    // The browser hung up (reset pressed, tab closed). Stop before paying for
    // another turn nobody will read.
    if (signal?.aborted) throw new AbortedError();
    if (++turns > MAX_TURNS) {
      throw new Error(`${agent} exceeded ${MAX_TURNS} turns without calling ${cfg.terminal}.`);
    }

    const stream = client.messages.stream({
      model: modelFor(cfg.skillFile),
      max_tokens: 16000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: cfg.effort },
      system: PREAMBLE + skill(cfg.skillFile),
      tools: cfg.tools,
      messages,
    }, { signal });

    for await (const event of stream) {
      if (event.type === "content_block_delta") {
        if (event.delta.type === "thinking_delta") emit({ t: "thinking", text: event.delta.thinking });
        else if (event.delta.type === "text_delta") emit({ t: "text", text: event.delta.text });
      }
    }

    const message = await stream.finalMessage();
    if (signal?.aborted) throw new AbortedError();
    emit({ t: "turn_end" }); // lets the client flush its line buffer between turns
    messages.push({ role: "assistant", content: message.content });

    if (message.stop_reason === "refusal") {
      throw new Error(`${agent} declined the request (${message.stop_details?.category ?? "no category"}).`);
    }

    const calls = message.content.filter((b) => b.type === "tool_use");
    if (calls.length === 0) {
      // No tool call and no submission — nudge once rather than hanging.
      messages.push({ role: "user", content: `Call ${cfg.terminal} now with your conclusion.` });
      continue;
    }

    const results = [];
    for (const call of calls) {
      if (call.name === cfg.terminal) {
        submitted = call.input;
        results.push({ type: "tool_result", tool_use_id: call.id, content: "Submitted." });
        continue;
      }
      emit({ t: "tool_call", name: call.name, input: call.input });
      const result = runTool(call.name, call.input);
      emit({ t: "tool_result", name: call.name, result });
      results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(result) });
    }

    if (!submitted) messages.push({ role: "user", content: results });
  }

  return { result: submitted, usage_turns: turns };
}

export { MODEL, modelFor };
