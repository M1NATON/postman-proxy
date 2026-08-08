// аккаунты: загрузка/сохранение, выбор по auth/модели
import fs from "node:fs";
import { DEFAULT_WORKSPACE, DIR, FILE_ACCOUNTS, UNIVERSAL_API_KEY } from "./config.js";

function seedFromEnv() {
  let token = process.env.POSTMAN_ACCESS_TOKEN ?? "";
  if (!token) {
    try {
      const line = fs
        .readFileSync(`${DIR}/.env`, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("POSTMAN_ACCESS_TOKEN="));
      if (line) token = line.slice("POSTMAN_ACCESS_TOKEN=".length).trim().replace(/^["']|["']$/g, "");
    } catch { /* нет .env */ }
  }
  return token
    ? { id: "default", name: "Default", token, workspaceId: DEFAULT_WORKSPACE, models: ["GPT_56_SOL"] }
    : null;
}

let accounts = loadAccounts();

function loadAccounts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE_ACCOUNTS, "utf8"));
    if (Array.isArray(parsed.accounts) && parsed.accounts.length) {
      return parsed.accounts.map((a) => ({ ...a, enabled: a.enabled !== false }));
    }
  } catch { /* нет файла */ }
  const seed = seedFromEnv();
  const list = seed ? [{ ...seed, enabled: true }] : [];
  if (list.length) fs.writeFileSync(FILE_ACCOUNTS, JSON.stringify({ accounts: list }, null, 2));
  return list;
}

export function saveAccounts(list) {
  accounts = list;
  fs.writeFileSync(FILE_ACCOUNTS, JSON.stringify({ accounts: list }, null, 2));
}

export function getAccounts() {
  return accounts;
}

export function normalizeOptions(o) {
  const src = o && typeof o === "object" ? o : {};
  return {
    enableWebAccess: src.enableWebAccess === undefined ? true : Boolean(src.enableWebAccess),
    autoRun: Boolean(src.autoRun),
    thinkingLevel: ["low", "medium", "high"].includes(src.thinkingLevel) ? src.thinkingLevel : "medium",
    failover: src.failover === undefined ? true : Boolean(src.failover),
  };
}

export function publicAccount(a) {
  return {
    id: a.id,
    name: a.name,
    enabled: a.enabled !== false,
    hasToken: Boolean(a.token),
    tokenMasked: a.token ? a.token.slice(0, 8) + "…" : "",
    workspaceId: a.workspaceId,
    folder: a.folder ?? null,
    models: a.models ?? [],
    options: a.options ?? {},
  };
}

export function accountFromAuth(req) {
  const h = req.headers["authorization"] ?? "";
  const key = h.replace(/^Bearer\s+/i, "").trim();
  if (!key) return null;
  // общий ключ — дефолтный роутинг (accounts[0] + failover), не привязан к аккаунту
  if (key === UNIVERSAL_API_KEY) return null;
  const acct = accounts.find((a) => a.id === key || a.name === key || a.token === key) ?? null;
  // отключённый аккаунт нельзя использовать даже явно — уходим в дефолтный роутинг
  return acct && acct.enabled !== false ? acct : null;
}

export function parseModel(model, authAcct) {
  const fallback = authAcct ?? accounts.find((a) => a.enabled !== false) ?? accounts[0] ?? null;
  if (!model) return { account: fallback, name: "GPT_56_SOL" };
  const at = model.lastIndexOf("@");
  if (at > 0) {
    const acct = accounts.find((a) => a.id === model.slice(at + 1) && a.enabled !== false);
    if (acct) return { account: acct, name: model.slice(0, at) };
  }
  return { account: fallback, name: model };
}
