// сессии: conversationId (LRU) + состояние тулов (TTL) + определение рабочей папки
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATIONS_MAX, TOOL_STATE_TTL_MS } from "./config.js";
import { sessionKey } from "./messages.js";

/* ---------- conversationId (живёт на стороне Postman) ---------- */

const conversations = new Map(); // `${acctId}:${folderKey}:${sessionKey}` -> conversationId

export function hasConversation(convKey) {
  return conversations.has(convKey);
}

export function getConversation(convKey) {
  return conversations.get(convKey) ?? null;
}

export function setConversation(convKey, id) {
  conversations.delete(convKey);
  conversations.set(convKey, id);
  if (conversations.size > CONVERSATIONS_MAX) {
    const oldest = conversations.keys().next().value;
    conversations.delete(oldest);
  }
}

export function deleteConversation(convKey) {
  conversations.delete(convKey);
}

export function convKeyFor(acct, key) {
  const folderKey = acct.folder ? path.resolve(acct.folder).toLowerCase() : "cloud";
  return `${acct.id}:${folderKey}:${key}`;
}

/* ---------- состояние открытого цикла тулов ---------- */

// convKey -> { convId, toolGroupId, mapping: Map(opencodeCallId -> {pmId, pmName, pmArgs}), ts }
const toolState = new Map();

export function getToolState(convKey) {
  const st = toolState.get(convKey);
  if (!st) return null;
  if (Date.now() - st.ts > TOOL_STATE_TTL_MS) {
    toolState.delete(convKey);
    return null;
  }
  return st;
}

export function setToolState(convKey, st) {
  toolState.set(convKey, { ...st, ts: Date.now() });
}

export function deleteToolState(convKey) {
  toolState.delete(convKey);
}

/* ---------- определение рабочей папки из запроса ---------- */

function validDirectory(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let candidate = value.trim().replace(/^[`"']|[`"']$/g, "");
  try { candidate = decodeURIComponent(candidate); } catch { /* не URL-encoded */ }
  if (candidate.startsWith("file://")) {
    try { candidate = fileURLToPath(candidate); } catch { return null; }
  }
  if (!path.isAbsolute(candidate)) return null;
  const resolved = path.resolve(candidate);
  try { return fs.statSync(resolved).isDirectory() ? resolved : null; } catch { return null; }
}

export function requestDirectory(req, body, acct) {
  const headers = ["x-opencode-directory", "x-opencode-cwd", "x-project-directory", "x-working-directory", "x-cwd"];
  for (const name of headers) {
    const found = validDirectory(req.headers[name]);
    if (found) return { folder: found, source: `header:${name}` };
  }

  const meta = body?.metadata ?? body?.meta ?? {};
  for (const value of [body?.cwd, body?.directory, body?.projectPath, meta.cwd, meta.directory, meta.projectPath, meta.workingDirectory]) {
    const found = validDirectory(value);
    if (found) return { folder: found, source: "request metadata" };
  }

  // opencode сообщает cwd в системном сообщении. Разбираем только доверенный
  // системный контекст, но не текст пользователя.
  const systemText = (body?.messages ?? [])
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => c.text ?? "").join("\n")))
    .join("\n");
  const patterns = [
    /(?:working directory|current directory|project directory|workspace directory|cwd)\s*[:=]\s*[`"']?([^\r\n<]+?)[`"']?\s*(?:\r?$|<)/gim,
    /<cwd>\s*([^<\r\n]+)\s*<\/cwd>/gim,
  ];
  for (const re of patterns) {
    for (const match of systemText.matchAll(re)) {
      const found = validDirectory(match[1]);
      if (found) return { folder: found, source: "system context" };
    }
  }

  return { folder: validDirectory(acct?.folder), source: "account fallback" };
}

export function sessionKeyForMessages(messages) {
  return sessionKey(messages);
}
