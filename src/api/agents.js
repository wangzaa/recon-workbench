/**
 * agents.js (client) — talks to the dev-server agent API.
 *
 * The browser never sees an API key. It POSTs a prompt to /api/agent/<name>
 * and reads back a stream of events produced by a real tool-use loop.
 */

/**
 * Run one agent, streaming events to `onEvent` as they arrive.
 * Resolves with the agent's structured submission. Rejects loudly on failure —
 * there is no scripted fallback.
 *
 * Pass an AbortSignal to cancel: aborting closes the HTTP connection, which the
 * server sees and uses to stop the model call, and this function then throws an
 * AbortError the caller is expected to swallow.
 */
export async function runAgent(agent, prompt, onEvent, signal) {
  const res = await fetch(`/api/agent/${agent}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`Agent API returned ${res.status} ${res.statusText}.`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = null;

  // An abort mid-stream must stop the reader too, or it keeps resolving reads
  // against a dead connection.
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
  for (;;) {
    if (signal?.aborted) throw new DOMException("Run aborted", "AbortError");
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    buffer += decoder.decode(value, { stream: true });

    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;

      let event;
      try {
        event = JSON.parse(line.slice(6));
      } catch {
        continue;
      }
      if (event.t === "error") throw new Error(event.message);
      if (event.t === "done") done = event;
      else onEvent(event);
    }
  }

  if (!done) {
    if (signal?.aborted) throw new DOMException("Run aborted", "AbortError");
    throw new Error(`${agent} stream ended without a result.`);
  }
  return done.result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Is the agent API configured with a key? */
export async function checkHealth() {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } catch (err) {
    return { live: false, model: null, detail: `Agent API unreachable: ${err.message}` };
  }
}
