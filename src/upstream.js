// апстрим: SSE-парсер, fetch с ретраями, прогон одного запроса
import { UPSTREAM_URL } from "./config.js";
import { bump } from "./stats.js";
import { upstreamHeaders } from "./payload.js";

export function mapUpstreamEvent(evt) {
  if (evt?.result === "failure") {
    return { kind: "error", message: evt.message ?? "unknown upstream failure" };
  }
  switch (evt?.eventType) {
    case "textChunk":
      return { kind: "text", text: evt.data?.textContent ?? "" };
    case "conversation":
      return { kind: "conversation", id: evt.data?.id };
    case "usage":
      return { kind: "usage", data: evt.data };
    default:
      return null;
  }
}

export async function* sseEvents(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = raw.split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n");
      if (data) yield data;
    }
  }
}

export const openAiChunk = (text, model, finish = null) => ({
  id: "chatcmpl-proxy",
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, delta: text ? { role: "assistant", content: text } : {}, finish_reason: finish }],
});

export async function fetchUpstream(payload, acct, tries = 3) {
  for (let i = 0; ; i++) {
    let up;
    try {
      up = await fetch(UPSTREAM_URL, {
        method: "POST",
        headers: upstreamHeaders(acct),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      continue;
    }
    if (up.status !== 429 || i === tries - 1) return up;
    const retryAfter = Number(up.headers.get("retry-after"));
    const wait = Number.isFinite(retryAfter) ? retryAfter : 10 * (i + 1);
    await new Promise((r) => setTimeout(r, Math.min(Math.max(wait, 1), 60) * 1000));
  }
}

// прогон одного апстрим-запроса: { full, failed, convId, rawEvents, wrote, toolCalls, toolGroupId }
export async function runUpstream(payload, acct, model, wantStream, res, suppressStream = false) {
  const up = await fetchUpstream(payload, acct);
  if (!up.ok) {
    const text = await up.text();
    return { full: "", failed: `upstream ${up.status}: ${text.slice(0, 200)}`, rawEvents: [], toolCalls: [], toolGroupId: null };
  }
  let full = "";
  let failed = null;
  let convId = null;
  let wrote = false;
  const rawEvents = [];
  const toolCalls = new Map(); // toolCallId -> { id, name, args }
  let toolGroupId = null;
  for await (const data of sseEvents(up.body)) {
    let evt;
    try { evt = JSON.parse(data); } catch { continue; }
    const mapped = mapUpstreamEvent(evt);
    if (!mapped && evt?.eventType !== "toolCallChunk") continue;
    if (rawEvents.length < 5) rawEvents.push(data.slice(0, 250));

    if (evt?.eventType === "toolCallChunk") {
      for (const tc of evt.data?.toolCalls ?? []) {
        toolGroupId = tc.toolCallGroupId ?? toolGroupId;
        const cur = toolCalls.get(tc.id) ?? { id: tc.id, name: tc.function?.name ?? "", args: "" };
        if (tc.function?.name) cur.name = tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        toolCalls.set(tc.id, cur);
      }
      continue;
    }

    if (mapped.kind === "error") { failed = mapped.message; break; }
    if (mapped.kind === "conversation" && mapped.id) convId = mapped.id;
    if (mapped.kind === "text" && mapped.text) {
      full += mapped.text;
      if (wantStream && !suppressStream) { res.write(`data: ${JSON.stringify(openAiChunk(mapped.text, model))}\n\n`); wrote = true; }
    }
    if (mapped.kind === "usage") bump(acct.id, { usage: mapped.data });
  }
  return { full, failed, convId, rawEvents, wrote, toolCalls: [...toolCalls.values()], toolGroupId };
}
