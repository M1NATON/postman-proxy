// Персистентная статистика (stats.json) и живой лог текущего процесса.
import fs from "node:fs";
import { FILE_STATS } from "./config.js";

const RECORD_VERSION = 2;
const activity = [];
let statsTimer = null;
let normalizedOnLoad = false;

function finiteCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function emptyRecord() {
  return {
    version: RECORD_VERSION,
    requests: 0,
    successes: 0,
    errors: 0,
    chars: 0,
    lastError: null,
    lastOk: null,
    lastAttempt: null,
    usage: null,
  };
}

function normalizeRecord(value) {
  const src = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const legacy = finiteCount(src.version) < RECORD_VERSION;
  const errors = finiteCount(src.errors);
  // В старой схеме requests увеличивался только при успехе, а errors — отдельно.
  const successes = src.successes == null ? finiteCount(src.requests) : finiteCount(src.successes);
  const requests = legacy
    ? Math.max(finiteCount(src.requests), successes + errors)
    : Math.max(finiteCount(src.requests), successes + errors);
  const record = {
    ...src,
    version: RECORD_VERSION,
    requests,
    successes,
    errors,
    chars: finiteCount(src.chars),
    lastError: src.lastError == null ? null : String(src.lastError),
    lastOk: Number.isFinite(Number(src.lastOk)) ? Number(src.lastOk) : null,
    lastAttempt: Number.isFinite(Number(src.lastAttempt))
      ? Number(src.lastAttempt)
      : (Number.isFinite(Number(src.lastOk)) ? Number(src.lastOk) : null),
    usage: src.usage && typeof src.usage === "object" ? src.usage : null,
  };
  if (legacy || JSON.stringify(record) !== JSON.stringify(src)) normalizedOnLoad = true;
  return record;
}

function loadStats() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE_STATS, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([id, value]) => [id, normalizeRecord(value)]));
  } catch {
    return {};
  }
}

const stats = loadStats();

function writeStats() {
  try { fs.writeFileSync(FILE_STATS, JSON.stringify(stats, null, 2)); } catch { /* статистика не должна ронять прокси */ }
}

function saveStats() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(writeStats, 300);
}

function recordFor(acctId) {
  return (stats[acctId] ??= emptyRecord());
}

// Обновление метаданных (например, usage) без изменения числа запросов.
export function bump(acctId, patch = {}) {
  const s = recordFor(acctId);
  if (Object.prototype.hasOwnProperty.call(patch, "usage")) {
    s.usage = patch.usage && typeof patch.usage === "object" ? patch.usage : null;
  }
  saveStats();
}

// Ровно один вызов на завершившуюся попытку аккаунта — успешную или ошибочную.
export function recordAttempt(acctId, { ok, chars = 0, error = null, at = Date.now() } = {}) {
  const s = recordFor(acctId);
  s.requests++;
  s.lastAttempt = at;
  if (ok) {
    s.successes++;
    s.chars += finiteCount(chars);
    s.lastOk = at;
    s.lastError = null;
  } else {
    s.errors++;
    s.lastError = String(error || "unknown error");
  }
  saveStats();
  return s;
}

export function deleteStats(acctId) {
  if (!Object.prototype.hasOwnProperty.call(stats, acctId)) return;
  delete stats[acctId];
  saveStats();
}

export function getStats() {
  return stats;
}

export function logActivity(acctId, model, chars, ok, err, kind = "request") {
  activity.unshift({
    t: Date.now(),
    acct: acctId,
    model: model || "—",
    chars: finiteCount(chars),
    ok: Boolean(ok),
    err: err == null ? null : String(err),
    kind,
  });
  if (activity.length > 100) activity.pop();
}

export function getActivity() {
  return activity;
}

// Безопасно фиксируем миграцию после полной и успешной загрузки файла.
if (normalizedOnLoad) saveStats();
