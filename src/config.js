import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// загрузка .env без зависимостей: токены и личные id живут только локально
function loadDotEnv() {
  try {
    for (const line of fs.readFileSync(path.join(DIR, ".env"), "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch { /* нет .env — работаем на переменных окружения */ }
}
loadDotEnv();

export const PORT = Number(process.env.PORT ?? 8317);
export const UPSTREAM_URL = "https://gateway.postman.com/chat";
export const APP_VERSION = "12.22.8";
// workspace по умолчанию — из .env, личные id в репозиторий не попадают
export const DEFAULT_WORKSPACE = process.env.DEFAULT_WORKSPACE ?? "00000000-0000-0000-0000-000000000000";
export const UNIVERSAL_API_KEY = process.env.PROXY_API_KEY ?? "postman-proxy";
// id аккаунта Postman для заголовка referer (не обязательны)
export const POSTMAN_USER_ID = process.env.POSTMAN_USER_ID ?? "";
export const POSTMAN_TEAM_ID = process.env.POSTMAN_TEAM_ID ?? "";
export const QUERY_MAX = 9500; // шлюз молча режет запросы длиннее 10000 символов
export const BODY_MAX_BYTES = Number(process.env.BODY_MAX_BYTES ?? 2 * 1024 * 1024);
export const TOOL_ITER_MAX = 30;
export const CONVERSATIONS_MAX = 500;
export const TOOL_STATE_TTL_MS = 10 * 60 * 1000;
export const LOG_MAX_BYTES = 1024 * 1024;

// подробный лог только при DEBUG=1 ([sys]-дампы и т.п.)
export const VERBOSE = process.env.DEBUG === "1";

export const FILE_ACCOUNTS = path.join(DIR, "accounts.json");
export const FILE_STATS = path.join(DIR, "stats.json");
export const FILE_DASHBOARD = path.join(DIR, "dashboard.html");
export const FILE_DEBUG = path.join(DIR, "postman-proxy-debug.log");

// ротируемый лог: >1 МБ → сдвигаем в .old
export function dlog(...args) {
  try {
    const line = `${new Date().toISOString()} ${args.join(" ")}\n`;
    const st = fs.statSync(FILE_DEBUG);
    if (st.size > LOG_MAX_BYTES) {
      try { fs.renameSync(FILE_DEBUG, FILE_DEBUG + ".old"); } catch { /* ок */ }
    }
    fs.appendFileSync(FILE_DEBUG, line);
  } catch { /* ок */ }
}

export function dlogV(...args) {
  if (VERBOSE) dlog(...args);
}
