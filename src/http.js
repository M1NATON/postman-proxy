// HTTP-сервер: OpenAI-совместимый API + панель + API панели
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  BODY_MAX_BYTES, dlog, dlogV, FILE_DASHBOARD, PORT,
} from "./config.js";
import {
  accountFromAuth, getAccounts, parseModel, publicAccount, saveAccounts,
} from "./accounts.js";
import {
  deleteConversation, deleteToolState, getToolState, hasConversation,
  requestDirectory, setConversation,
} from "./session.js";
import { buildRequest } from "./payload.js";
import { executeTool } from "./tools.js";
import {
  packToolResponses, resultFromOpencode, routeToolCalls, toCamelArgs,
} from "./toolbridge.js";
import {
  fetchUpstream, mapUpstreamEvent, runUpstream, sseEvents,
} from "./upstream.js";
import { bump, deleteStats, getActivity, getStats, logActivity, recordAttempt } from "./stats.js";
import { flatten, msgText } from "./messages.js";

/* ----------------------- утилиты HTTP ----------------------- */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
  return true;
};

function readBody(req, maxBytes = BODY_MAX_BYTES) {
  return new Promise((ok, err) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        err(new HttpError(413, `request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", err);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

const sse = (res, obj, model) =>
  `data: ${JSON.stringify({ id: "chatcmpl-proxy", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: obj, finish_reason: null }] })}\n\n`;

// оценка токенов для счётчика контекста в клиенте (~4 символа на токен)
function estimateTokens(chars) {
  return Math.max(1, Math.ceil((chars ?? 0) / 4));
}

function usageField(promptChars, completionChars) {
  const prompt_tokens = estimateTokens(promptChars);
  const completion_tokens = estimateTokens(completionChars);
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

const sseUsage = (res, model, usage) =>
  `data: ${JSON.stringify({ id: "chatcmpl-proxy", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [], usage })}\n\n`;

function normalizeOptions(o) {
  const src = o && typeof o === "object" ? o : {};
  return {
    enableWebAccess: src.enableWebAccess === undefined ? true : Boolean(src.enableWebAccess),
    autoRun: Boolean(src.autoRun),
    thinkingLevel: ["low", "medium", "high"].includes(src.thinkingLevel) ? src.thinkingLevel : "medium",
    failover: src.failover === undefined ? true : Boolean(src.failover),
  };
}

/* ----------------------- /v1/chat/completions ----------------------- */

async function handleChat(req, res) {
  const body = await readJsonBody(req);
  const authAcct = accountFromAuth(req);
  const { account, name } = parseModel(body.model, authAcct);
  if (!account) return json(res, 400, { error: "нет аккаунтов: добавь в панели http://localhost:8317/" });

  // Папка аккаунта — запасной вариант; для каждого запроса используем cwd клиента.
  const directory = requestDirectory(req, body, account);
  const folder = directory.folder;

  const wantStream = body.stream === true;
  const clientTools = Array.isArray(body.tools) && body.tools.length > 0;
  const toolResults = (body.messages ?? []).filter((m) => m.role === "tool");

  // failover: выбранный аккаунт + остальные с options.failover !== false; отключённые не участвуют
  const candidates = [account, ...getAccounts().filter((a) => a.id !== account.id && (a.options?.failover !== false))]
    .filter((a) => a.enabled !== false)
    .map((a) => ({ ...a, folder }));
  if (!candidates.length) {
    return json(res, 503, { error: "нет включённых аккаунтов — включи хотя бы один в панели http://localhost:8317/" });
  }

  // открытый цикл тулов — продолжаем на том же аккаунте (без failover)
  const pendingKey = buildRequest({ ...body, model: name }, candidates[0], false).convKey;
  const pending = getToolState(pendingKey);
  if (pending && toolResults.length) {
    return handleToolResults(req, res, body, name, wantStream, candidates[0], pending, pendingKey);
  }

  // пробуем аккаунты по очереди, пока один не даст результат
  let last = null;
  for (const candidate of candidates) {
    let attempt;
    try {
      attempt = await attemptInitial(candidate, body, name);
    } catch (e) {
      const reason = String(e?.message ?? e);
      attempt = { outcome: "fail", reason, failed: reason };
    }
    if (attempt.outcome === "ok") {
      dlog(`[req] acct=${candidate.id} model=${name} folder="${candidate.folder ?? ""}" folderSource=${directory.source} msgs=${body.messages?.length ?? 0} conv=${attempt.convUsed} queryLen=${attempt.payload?.input?.query?.length ?? "?"}`);
      if (body.messages?.[0]) dlogV(`[sys] ${msgText(body.messages[0]).replace(/\n/g, " ⏎ ").slice(0, 500)}`);
      return finishAttempt(req, res, body, name, wantStream, candidate, attempt, clientTools);
    }
    const reason = attempt.reason ?? attempt.failed ?? "empty response";
    recordAttempt(candidate.id, { ok: false, error: reason });
    logActivity(candidate.id, name, 0, false, reason);
    last = { ...attempt, failed: reason };
    dlog(`[failover] acct=${candidate.id} не сработал (${reason}) — пробуем дальше`);
  }

  // Все попытки уже записаны на конкретные аккаунты; возвращаем последнюю ошибку.
  if (wantStream) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  if (last?.failed) {
    dlog(`[up] FAIL: ${last.failed}`);
    if (wantStream) {
      res.write(sse(res, { content: last.failed }, name));
      res.write(sse(res, {}, name).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    return json(res, 502, { error: last.failed });
  }
  if (wantStream) {
    res.write(sse(res, {}, name).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  return json(res, 200, {
    id: "chatcmpl-proxy",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
  });
}

// один кандидат: первичный запрос (с конверсацией, при пустоте — stateless)
async function attemptInitial(candidate, body, name) {
  let { payload, convKey } = buildRequest({ ...body, model: name }, candidate, false);
  const convUsed = hasConversation(convKey);
  let r = await runUpstream(payload, candidate, name, false, null, true);
  if (r.failed) return { outcome: "fail", reason: r.failed, convKey, convUsed };
  if (r.full === "" && !r.toolCalls.length && convUsed) {
    // сессия зависла — сброс и stateless
    dlog(`[fb] пустой ответ с conv (${candidate.id}) — сброс сессии, retry stateless`);
    deleteConversation(convKey);
    ({ payload } = buildRequest({ ...body, model: name }, candidate, true));
    r = await runUpstream(payload, candidate, name, false, null, true);
  }
  if (r.failed) return { outcome: "fail", reason: r.failed, convKey, convUsed };
  if (r.full) return { outcome: "ok", r, convKey, convUsed, payload };
  if (r.toolCalls.length) return { outcome: "ok", r, convKey, convUsed, payload };
  return { outcome: "fail", reason: "empty response", convKey, convUsed, r };
}

// результат успешного кандидата: стрим/JSON текста или маршрут тулов
async function finishAttempt(req, res, body, name, wantStream, candidate, attempt, clientTools) {
  const { convKey, r } = attempt;
  // полный контекст клиента — для счётчика токенов
  const promptChars = flatten(body.messages ?? []).length;
  if (wantStream) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });

  if (r.toolCalls.length && !r.failed) {
    const routed = await routeToolCalls(res, body, candidate, name, wantStream, convKey, r, clientTools);
    if (routed.done) {
      recordAttempt(candidate.id, { ok: true, chars: 0 });
      logActivity(candidate.id, name, 0, true, null, "tool");
      return;
    }
    // внутренний цикл завершился текстом или пустотой
    const r2 = routed.r;
    if (r2.failed) {
      recordAttempt(candidate.id, { ok: false, error: r2.failed });
      logActivity(candidate.id, name, 0, false, r2.failed);
      dlog(`[up] FAIL: ${r2.failed}`);
      if (wantStream) {
        res.write(sse(res, { content: r2.failed }, name));
        res.write(sse(res, {}, name).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return json(res, 502, { error: r2.failed });
    }
    if (r2.full) return streamText(req, res, body, name, wantStream, candidate, convKey, r2, promptChars);
    return streamEmpty(req, res, body, name, wantStream);
  }

  if (r.full) return streamText(req, res, body, name, wantStream, candidate, convKey, r, promptChars);
  return streamEmpty(req, res, body, name, wantStream);
}

function streamText(req, res, body, name, wantStream, candidate, convKey, r, promptChars = 0) {
  if (r.convId) setConversation(convKey, r.convId);
  recordAttempt(candidate.id, { ok: true, chars: r.full.length });
  logActivity(candidate.id, name, r.full.length, true);
  dlog(`[up] textLen=${r.full.length}`);
  if (wantStream) {
    if (r.full) res.write(sse(res, { content: r.full }, body.model));
    res.write(sse(res, {}, body.model).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
    res.write(sseUsage(res, body.model, usageField(promptChars, r.full.length)));
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  return json(res, 200, {
    id: "chatcmpl-proxy",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content: r.full }, finish_reason: "stop" }],
    usage: usageField(promptChars, r.full.length),
  });
}

function streamEmpty(req, res, body, name, wantStream) {
  dlog("[up] EMPTY");
  if (wantStream) {
    res.write(sse(res, {}, name).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  return json(res, 200, {
    id: "chatcmpl-proxy",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
  });
}

// продолжение открытого цикла тулов (opencode вернул результаты)
async function handleToolResults(req, res, body, name, wantStream, requestAccount, pending, convKey) {
  const results = [];
  for (const tr of (body.messages ?? []).filter((m) => m.role === "tool")) {
    const m = pending.mapping.get(tr.tool_call_id);
    if (!m) continue;
    let result;
    const pmArgs = toCamelArgs(m.pmArgs);
    if (["readFile", "listDirectory", "glob"].includes(m.pmName)) {
      // opencode уже исполнил тул (и спросил разрешение, если нужно) — прокси не блокирует
      result = await executeTool(m.pmName, pmArgs, requestAccount, true);
    } else {
      result = resultFromOpencode(m.pmName, pmArgs, tr.content);
    }
    dlog(`[tools] ${m.pmName} <- opencode -> ${JSON.stringify(result).slice(0, 200)}`);
    results.push({ toolCallId: m.pmId, name: m.pmName, result });
  }
  deleteToolState(convKey);
  if (wantStream) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });

  let r;
  if (pending.convId && results.length) {
    const cont = buildRequest({ ...body, model: name }, requestAccount, true);
    cont.payload.input.chatType = "TOOL_RESPONSE";
    cont.payload.input.query = "";
    cont.payload.input.conversationId = pending.convId;
    cont.payload.input.toolCallGroupId = pending.toolGroupId ?? null;
    cont.payload.input.toolResponses = packToolResponses(results);
    delete cont.payload.input.toolResponse;
    r = await runUpstream(cont.payload, requestAccount, name, wantStream, res, true);
    if (!r.failed && !r.full && !r.toolCalls.length) {
      // сессия Postman зависла на продолжении тулов — сброс и stateless с полным контекстом
      dlog(`[fb] пустое продолжение тулов (${requestAccount.id}) — сброс сессии, retry stateless`);
      deleteConversation(convKey);
      const fresh = buildRequest({ ...body, model: name }, requestAccount, true);
      const r2 = await runUpstream(fresh.payload, requestAccount, name, wantStream, res, true);
      if (r2.failed) { dlog(`[up] FAIL (stateless retry): ${r2.failed}`); r = r2; }
      else if (r2.full || r2.toolCalls.length) r = r2;
      else dlog("[up] EMPTY (stateless retry тоже пуст)");
    }
  } else {
    r = { full: "", failed: null, convId: null, rawEvents: [], wrote: false, toolCalls: [], toolGroupId: null };
  }

  if (r.toolCalls.length && !r.failed && !r.wrote) {
    const routed = await routeToolCalls(res, body, requestAccount, name, wantStream, convKey, r, true);
    if (routed.done) return;
    r = routed.r;
  }
  if (r.failed) {
    recordAttempt(requestAccount.id, { ok: false, error: r.failed });
    logActivity(requestAccount.id, name, 0, false, r.failed);
    dlog(`[up] FAIL: ${r.failed}`);
    if (wantStream) {
      res.write(sse(res, { content: r.failed }, name));
      res.write(sse(res, {}, name).replace(`"finish_reason":null`, `"finish_reason":"stop"`));
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    return json(res, 502, { error: r.failed });
  }
  if (r.full) return streamText(req, res, body, name, wantStream, requestAccount, convKey, r);
  return streamEmpty(req, res, body, name, wantStream);
}

/* ----------------------- тест аккаунта ----------------------- */

async function testAccount(acct) {
  const probe = { model: acct.models?.[0] ?? "GPT_56_SOL", messages: [{ role: "user", content: "привет" }] };
  const { payload } = buildRequest(probe, acct, true);
  let up;
  try {
    up = await fetchUpstream(payload, acct, 1);
  } catch (e) {
    const error = String(e?.message ?? e);
    recordAttempt(acct.id, { ok: false, error });
    logActivity(acct.id, probe.model, 0, false, error, "test");
    return { ok: false, error };
  }
  if (!up.ok) {
    const text = await up.text();
    const error = `upstream ${up.status}: ${text.slice(0, 200)}`;
    recordAttempt(acct.id, { ok: false, error });
    logActivity(acct.id, probe.model, 0, false, error, "test");
    return { ok: false, status: up.status, error: text.slice(0, 300) };
  }
  let reply = "";
  let failed = null;
  for await (const data of sseEvents(up.body)) {
    try {
      const evt = mapUpstreamEvent(JSON.parse(data));
      if (evt?.kind === "error") { failed = evt.message; break; }
      if (evt?.kind === "text") reply += evt.text;
      if (evt?.kind === "usage") bump(acct.id, { usage: evt.data });
    } catch { /* пропуск */ }
  }
  if (failed) {
    recordAttempt(acct.id, { ok: false, error: failed });
    logActivity(acct.id, probe.model, 0, false, failed, "test");
    return { ok: false, error: failed };
  }
  recordAttempt(acct.id, { ok: true, chars: reply.length });
  logActivity(acct.id, probe.model, reply.length, true, null, "test");
  return { ok: true, reply: reply.slice(0, 300) };
}

/* ----------------------- API панели ----------------------- */

async function handleApi(req, res, url) {
  const m = url.pathname.split("/").filter(Boolean); // ["api", ...]
  if (m[0] !== "api") return null;
  const id = m[2];
  const accounts = getAccounts();

  if (req.method === "GET" && m[1] === "accounts") {
    return json(res, 200, accounts.map(publicAccount));
  }
  if (req.method === "GET" && m[1] === "stats") {
    const out = {};
    for (const a of accounts) out[a.id] = getStats()[a.id] ?? null;
    return json(res, 200, { stats: out });
  }
  if (req.method === "GET" && m[1] === "activity") {
    return json(res, 200, { activity: getActivity() });
  }
  if (req.method === "POST" && m[1] === "accounts" && !id) {
    const b = await readJsonBody(req);
    if (!b.token || typeof b.token !== "string" || b.token.length < 20) {
      return json(res, 400, { error: "токен слишком короткий — это точно не x-access-token?" });
    }
    const acct = {
      id: b.id ?? `acct_${crypto.randomUUID().slice(0, 8)}`,
      name: String(b.name ?? "Account").trim() || "Account",
      enabled: b.enabled === undefined ? true : Boolean(b.enabled),
      token: b.token.trim(),
      workspaceId: String(b.workspaceId ?? "").trim(),
      folder: b.folder ? String(b.folder).trim() : null,
      models: Array.isArray(b.models) && b.models.length ? b.models.map(String).map((s) => s.trim()).filter(Boolean) : ["GPT_56_SOL"],
      options: normalizeOptions(b.options),
    };
    if (accounts.some((a) => a.id === acct.id)) return json(res, 409, { error: "аккаунт с таким id уже есть" });
    saveAccounts([...accounts, acct]);
    dlog(`[api] аккаунт добавлен: ${acct.id} (${acct.name})`);
    return json(res, 200, publicAccount(acct));
  }
  if (req.method === "PUT" && id) {
    const acct = accounts.find((a) => a.id === id);
    if (!acct) return json(res, 404, { error: "нет такого аккаунта" });
    const b = await readJsonBody(req);
    if (b.name !== undefined) acct.name = String(b.name).trim() || acct.name;
    if (b.enabled !== undefined) acct.enabled = Boolean(b.enabled);
    if (b.token) acct.token = String(b.token).trim();
    if (b.workspaceId) acct.workspaceId = String(b.workspaceId).trim();
    if (b.folder !== undefined) acct.folder = b.folder ? String(b.folder).trim() : null;
    if (Array.isArray(b.models)) acct.models = b.models.map(String).map((s) => s.trim()).filter(Boolean);
    if (b.options !== undefined) acct.options = normalizeOptions(b.options);
    saveAccounts(accounts);
    dlog(`[api] аккаунт обновлён: ${id}`);
    return json(res, 200, publicAccount(acct));
  }
  if (req.method === "DELETE" && id) {
    const acct = accounts.find((a) => a.id === id);
    if (!acct) return json(res, 404, { error: "нет такого аккаунта" });
    saveAccounts(accounts.filter((a) => a.id !== id));
    deleteStats(id);
    dlog(`[api] аккаунт удалён: ${id}`);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && m[1] === "accounts" && id && m[3] === "test") {
    const acct = accounts.find((a) => a.id === id);
    if (!acct) return json(res, 404, { error: "нет такого аккаунта" });
    return json(res, 200, await testAccount(acct));
  }
  return json(res, 404, { error: "not found" });
}

/* ----------------------- страховка от падений ----------------------- */

process.on("uncaughtException", (e) => {
  dlog(`[crash] uncaughtException: ${e?.stack ?? e}`);
});
process.on("unhandledRejection", (e) => {
  dlog(`[crash] unhandledRejection: ${e?.stack ?? e}`);
});

/* ----------------------- сервер ----------------------- */

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(FILE_DASHBOARD));
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      const active = getAccounts().filter((a) => a.enabled !== false);
      const multi = active.length > 1;
      const seen = new Set();
      const data = [];
      for (const a of active) {
        for (const model of a.models ?? []) {
          // обычное имя всегда доступно (резолвится в аккаунт по умолчанию),
          // с суффиксом — для явного выбора аккаунта
          for (const id of multi ? [model, `${model}@${a.id}`] : [model]) {
            if (seen.has(id)) continue;
            seen.add(id);
            data.push({ id, object: "model", created: 0, owned_by: a.name });
          }
        }
      }
      return json(res, 200, { object: "list", data });
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      return await handleChat(req, res);
    }
    const apiHandled = await handleApi(req, res, url);
    if (apiHandled) return;
    json(res, 404, { error: "not found" });
  } catch (e) {
    if (res.headersSent) {
      dlog(`[server] error after headers: ${String(e?.message ?? e)}`);
      return res.end();
    }
    json(res, Number(e?.status) || 500, { error: String(e?.message ?? e) });
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`proxy  : http://localhost:${PORT}/v1`);
  console.log(`панель : http://localhost:${PORT}/`);
  console.log(`аккаунтов: ${getAccounts().length}`);
});
