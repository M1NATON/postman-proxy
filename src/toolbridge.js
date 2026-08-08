// мост тулов: Postman-агент <-> тулы клиента (opencode), toolResponses
import path from "node:path";
import { dlog, TOOL_ITER_MAX } from "./config.js";
import { setConversation, setToolState } from "./session.js";
import { buildRequest } from "./payload.js";
import { executeTool } from "./tools.js";
import { runUpstream } from "./upstream.js";

export function toolSummary(result, name) {
  if (result.status !== "SUCCESS") return result.error ?? "Failed";
  switch (name) {
    case "listDirectory": return "Listed directory";
    case "readFile": return `Read ${path.basename(result.data?.filePath ?? "")}`;
    case "glob": return `Found ${result.filePaths?.length ?? 0} file(s)`;
    case "shellCommand":
    case "shell_command":
    case "executeCommand":
    case "executeShellCommand": return `Command finished (exit ${result.exitCode ?? "?"})`;
    default: return result.message ?? "Tool executed";
  }
}

export function packToolResponses(results) {
  return results.map((r) => ({
    toolCallId: r.toolCallId,
    content: JSON.stringify(r.result),
    toolResponseSummary: toolSummary(r.result, r.name),
    toolResponseStatus: r.result.status,
  }));
}

// snake_case -> camelCase для аргументов нативных тулов opencode
export function toCamelArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    const camel = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    if (camel === "replaceAll") out.replaceAll = Boolean(v);
    else out[camel] = v;
  }
  return out;
}

const pick = (args, ...keys) => keys.map((k) => args[k]).find((v) => v !== undefined);

// нативные тулы opencode — их аргументы camelCase; для них же нормализуем проброс
const NATIVE_OPCODE_TOOLS = new Set(["read", "edit", "write", "bash", "glob", "grep", "patch", "task", "webfetch", "todowrite"]);

// Postman-тул -> нативный тул opencode (клиент исполнит и покажет в UI)
// Неизвестные тулы пробрасываем как есть — opencode знает свои (в т.ч. MCP).
export function mapToOpencodeCall(tc, index) {
  let args = {};
  try { args = JSON.parse(tc.args || "{}"); } catch { /* битый аргумент */ }
  switch (tc.name) {
    case "readFile": return { id: tc.id, index, name: "read", args: { filePath: pick(args, "filePath", "file_path") } };
    case "listDirectory": return { id: tc.id, index, name: "glob", args: { pattern: "**/*" } };
    case "glob": return { id: tc.id, index, name: "glob", args: { pattern: (args.globPatterns || []).join(" ") || "**/*" } };
    case "createFile": return { id: tc.id, index, name: "write", args: { filePath: pick(args, "filePath", "file_path"), content: args.content ?? "" } };
    case "editFile": return { id: tc.id, index, name: "edit", args: { filePath: pick(args, "filePath", "file_path"), oldString: pick(args, "oldString", "old_string"), newString: pick(args, "newString", "new_string"), replaceAll: Boolean(pick(args, "replaceAll", "replace_all", false)) } };
    case "shellCommand":
    case "shell_command":
    case "executeCommand":
    case "executeShellCommand": return { id: tc.id, index, name: "bash", args: { command: pick(args, "command", "command_line") ?? "", description: "Command requested by the Postman agent" } };
    default: return { id: tc.id, index, name: tc.name, args: NATIVE_OPCODE_TOOLS.has(tc.name) ? toCamelArgs(args) : args }; // проброс (MCP и др.)
  }
}

export function emitToolCalls(res, model, mapped, wantStream) {
  const created = Math.floor(Date.now() / 1000);
  const tcs = mapped.map((m) => ({ index: m.index, id: m.id, type: "function", function: { name: m.name, arguments: JSON.stringify(m.args) } }));
  if (wantStream) {
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-proxy", object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: tcs }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-proxy", object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "chatcmpl-proxy",
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: tcs }, finish_reason: "tool_calls" }],
  }));
}

// результат opencode (role:"tool") -> Postman-результат для write/edit/проброса
export function resultFromOpencode(pmName, pmArgs, ocContent) {
  const t = String(ocContent ?? "").toLowerCase();
  if (!/successfully|updated|created/i.test(t) && /denied|not found|failed|error|invalid|permission/i.test(t)) {
    return { status: "FAILED", failureType: "CLIENT_ERROR", error: String(ocContent).slice(0, 500) };
  }
  switch (pmName) {
    case "createFile":
      return { status: "SUCCESS", message: `Created file: ${path.basename(pmArgs.filePath ?? "")}`, filePath: pmArgs.filePath, contentLength: String(pmArgs.content ?? "").length, platform: "desktop" };
    case "editFile":
      return { status: "SUCCESS", message: `Edited file: ${path.basename(pmArgs.filePath ?? "")}`, filePath: pmArgs.filePath, updated: true, replacements: 1 };
    default:
      return { status: "SUCCESS", message: `Tool ${pmName} executed`, output: String(ocContent ?? "").slice(0, 200000) };
  }
}

// маршрутизация тулов: клиент умеет tool_calls → отдаём ему; иначе внутренний цикл
export async function routeToolCalls(res, body, requestAccount, name, wantStream, convKey, r, clientTools) {
  if (!r.toolCalls.length || r.failed || r.wrote) return { r, done: false };
  const mapped = [];
  for (let i = 0; i < r.toolCalls.length; i++) {
    const m = mapToOpencodeCall(r.toolCalls[i], i);
    if (m) mapped.push(m);
  }
  if (clientTools && mapped.length === r.toolCalls.length && r.convId) {
    if (r.convId) setConversation(convKey, r.convId);
    const mapping = new Map();
    for (const m of mapped) {
      const tc = r.toolCalls[m.index];
      let pmArgs = {};
      try { pmArgs = JSON.parse(tc.args || "{}"); } catch { /* ок */ }
      mapping.set(m.id, { pmId: tc.id, pmName: tc.name, pmArgs });
    }
    setToolState(convKey, { convId: r.convId, toolGroupId: r.toolGroupId, mapping });
    dlog(`[tools] → opencode: ${mapped.map((m) => `${m.name}(${JSON.stringify(m.args).slice(0, 80)})`).join(", ")}`);
    emitToolCalls(res, body.model, mapped, wantStream);
    return { r, done: true };
  }

  // внутренний цикл (клиент не умеет тулы)
  let toolIter = 0;
  while (r.toolCalls.length && !r.failed && !r.wrote && toolIter < TOOL_ITER_MAX) {
    toolIter++;
    if (r.convId) setConversation(convKey, r.convId);
    const calls = r.toolCalls.map((c) => `name=${c.name} args=${c.args}`);
    dlog(`[tools] iter=${toolIter} group=${r.toolGroupId} ${calls.join(" ;; ")}`);
    const resultsPromises = r.toolCalls.map(async (tc) => {
      let args = {};
      try { args = JSON.parse(tc.args || "{}"); } catch { /* битый аргумент */ }
      // внутренний цикл = клиент без разрешений — safety-блокировки активны
      const result = await executeTool(tc.name, args, requestAccount, false);
      dlog(`[tools] ${tc.name} -> ${JSON.stringify(result).slice(0, 200)}`);
      return { toolCallId: tc.id, name: tc.name, result };
    });
    const results = await Promise.all(resultsPromises);
    if (!r.convId) { dlog("[tools] нет conversationId для продолжения — прерываем цикл"); break; }

    const cont = buildRequest({ ...body, model: name }, requestAccount, true);
    cont.payload.input.chatType = "TOOL_RESPONSE";
    cont.payload.input.query = "";
    cont.payload.input.conversationId = r.convId;
    cont.payload.input.toolCallGroupId = r.toolGroupId ?? null;
    cont.payload.input.toolResponses = packToolResponses(results);
    delete cont.payload.input.toolResponse;
    r = await runUpstream(cont.payload, requestAccount, name, wantStream, res, true);
  }
  return { r, done: false };
}
