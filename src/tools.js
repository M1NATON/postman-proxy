// локальное исполнение тулов Postman-агента (файлы + терминал)
import fs from "node:fs";
import path from "node:path";
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { dlog } from "./config.js";

const exec = promisify(execCb);

// команды, которые прокси не исполнит никогда (даже при одобрении в клиенте)
const DANGEROUS_CMDS = [
  /\brm\s+-[a-z]*r[a-z]*f\b/i,                          // rm -rf / rm -fr
  /\b(del|erase)\s+(\/s|\/q|\/f)\b/i,                   // del /s /q /f
  /\b(rmdir|rd)\s+\/s\b/i,                              // rmdir /s
  /\bremove-item\b.*\b(recurse|force)\b/i,              // Remove-Item -Recurse -Force
  /\bformat\s+[a-zA-Z]:/i,                              // format C:
  /\bshutdown\b/i,                                      // shutdown / restart
  /\bdiskpart\b/i,                                      // diskpart
  /\bdd\s+if=/i,                                        // dd if=/dev/zero
  /\bmkfs\b/i,                                          // mkfs
  /\bchmod\s+-R\s+777\s+\//i,                           // chmod -R 777 /
  /\btruncate\s+--size\s+0\s+\//i,
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*:/,        // fork bomb
  /\b(iwr|invoke-webrequest|curl|wget|powershell)[^|]*\|\s*(iex|invoke-expression|bash|sh|cmd)\b/i, // скачать и выполнить
  /\b(curl|wget)\b.*\s(-o\b|-O\b|--output\b|--directory-prefix\b|--output-document\b)/i, // скачивание в файл
  /\bwget\b/i,                                          // wget всегда качает на диск
  /\b(iwr|invoke-webrequest)\b.*(-outfile\b|-o\b)/i,    // PowerShell-скачивание
  /\b(invoke-downloadfile|start-bitstransfer|bitsadmin)\b/i, // ещё качалки
  /\b(clear-content|set-content|remove-item|del|rm)\b.*\b(accounts\.json|\.env|stats\.json|postman-proxy\.mjs)\b/i, // наши файлы
];

// чувствительные файлы, которые агент не должен читать
const SENSITIVE_RE = [
  /^\.env/,                                             // .env, .env.local (кроме .env.example)
  /^\.npmrc$/, /^\.yarnrc$/, /^\.pypirc$/, /^\.netrc$/, /^\.pgpass$/,
  /^id_rsa$/, /^id_ed25519$/, /^id_dsa$/, /^id_ecdsa$/,
  /\.(pem|key|pfx|p12|ppk|secret|pcap|cap)$/i,
  /^credentials(\.|$)/, /^service-account.*\.json$/, /^vault.*/, /^keychain.*/,
];

function isSensitive(filePath) {
  const base = path.basename(filePath);
  if (base === ".env.example") return false;
  if (/^\.env/.test(base)) return true;
  if (SENSITIVE_RE.some((re) => re.test(base))) return true;
  return /[\\/]\.(ssh|gnupg|aws)[\\/]/i.test(filePath);
}

function isDangerous(command) {
  return DANGEROUS_CMDS.some((re) => re.test(command));
}

const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".cache", ".nuxt", ".output", ".vite", ".turbo", "out", "__pycache__", ".pytest_cache", ".mypy_cache", "venv", ".venv", "env", ".idea", ".vscode"]);
const BINARY_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff", ".tif", ".psd", ".heic", ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".7z", ".rar", ".xz", ".exe", ".dll", ".so", ".dylib", ".node", ".class", ".jar", ".war", ".wasm", ".o", ".a", ".lib", ".obj", ".pyc", ".bin", ".dat", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac", ".mp4", ".mov", ".avi", ".mkv", ".webm", ".flv", ".wmv", ".sqlite", ".db", ".iso", ".dmg", ".pkg", ".deb", ".rpm"]);

function resolveInRoot(root, p) {
  if (!root) return null;
  const abs = path.isAbsolute(p) ? p : path.join(root, p);
  const r = path.resolve(root);
  const a = path.resolve(abs);
  return (a === r || a.startsWith(r + path.sep)) ? a : null;
}

function listDirectory(args, root) {
  const includeHidden = args?.includeHidden ?? false;
  const depth = Math.min(args?.depth ?? 2, 5);
  const rel = args?.relativePath ?? "";
  let base = root;
  if (args?.directoryPath) {
    const resolved = resolveInRoot(root, args.directoryPath);
    if (!resolved) return { status: "FAILED", failureType: "PATH_TRAVERSAL", error: "Path traversal detected. Cannot access directories outside the workspace." };
    base = resolved;
  }
  const rel2 = rel ? path.relative(root, path.join(root, rel)) : "";
  if (rel2 && rel2.startsWith("..")) return { status: "FAILED", failureType: "PATH_TRAVERSAL", error: "Path traversal detected." };
  const target = rel2 ? path.join(root, rel2) : base;
  if (!fs.existsSync(target)) return { status: "FAILED", failureType: "DIRECTORY_NOT_FOUND", error: `The path "${rel || "."}" does not exist.`, basePath: root };
  if (!fs.statSync(target).isDirectory()) return { status: "FAILED", failureType: "NOT_A_DIRECTORY", error: `The path "${rel || "."}" is not a directory.`, basePath: root };
  const walk = (dir, curRel, level) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const ent of items) {
      if (!includeHidden && ent.name.startsWith(".")) continue;
      const relPath = curRel ? path.join(curRel, ent.name) : ent.name;
      if (ent.isDirectory()) {
        const node = { name: ent.name, type: "directory", path: relPath };
        if (level < depth && !IGNORE_DIRS.has(ent.name)) {
          try { node.children = walk(path.join(dir, ent.name), relPath, level + 1); } catch { /* ок */ }
        }
        out.push(node);
      } else {
        out.push({ name: ent.name, type: "file", path: relPath });
      }
    }
    return out;
  };
  const items = walk(target, rel2, 0);
  return { status: "SUCCESS", message: `Listed directory: ${rel2 || "."}`, basePath: root, currentPath: rel2 || ".", depth, items, totalCount: items.length };
}

function readFile(args, root, allowSensitive = false) {
  const filePath = args?.filePath;
  if (!filePath) return { status: "FAILED", failureType: "INVALID_PARAMS", error: "Invalid parameters for read-file tool. Required: filePath." };
  const target = resolveInRoot(root, filePath);
  if (!target) return { status: "FAILED", failureType: "PATH_OUTSIDE_WORKSPACE", error: `Invalid path: the specified path is outside the workspace directory (${filePath}).`, filePath };
  if (!allowSensitive && isSensitive(filePath)) {
    // клиент без тулов не может спросить — блокируем; иначе разрешение берёт клиент
    dlog(`[safety] ЗАБЛОКИРОВАНО чтение чувствительного файла (нет клиента с разрешениями): ${filePath}`);
    return { status: "FAILED", failureType: "FILE_IGNORED", error: `Файл защищён прокси (секреты/ключи): ${path.basename(filePath)}. Читать такие файлы агенту запрещено.`, filePath };
  }
  if (!fs.existsSync(target)) return { status: "FAILED", failureType: "FILE_NOT_FOUND", error: `File not found: ${filePath}`, filePath };
  if (fs.statSync(target).isDirectory()) return listDirectory({ directoryPath: target }, root);
  if (BINARY_EXT.has(path.extname(target).toLowerCase())) return { status: "FAILED", failureType: "BINARY_FILE", error: "Cannot read binary file", filePath };
  const size = fs.statSync(target).size;
  const whole = args?.limit === undefined;
  if (whole && size > 262144) {
    return { status: "FAILED", failureType: "FILE_TOO_LARGE", error: `File is above the 262144-byte whole-file read limit. Read a specific range with the limit/offset args.`, filePath, fileSizeBytes: size };
  }
  const lines = fs.readFileSync(target, "utf8").split("\n");
  const offset = Math.max(1, args?.offset ?? 1) - 1;
  const picked = args?.limit !== undefined ? lines.slice(offset, offset + args.limit) : lines.slice(offset);
  const content = picked.join("\n");
  return { status: "SUCCESS", data: { filePath, content, lineCount: picked.length } };
}

function glob(args, root) {
  const patterns = args?.globPatterns ?? [];
  if (!patterns.length) return { status: "FAILED", failureType: "INVALID_ARGUMENTS", error: "Provide at least one glob pattern to match against." };
  const target = args?.path ? (resolveInRoot(root, args.path) ?? root) : root;
  const ignore = new Set([...(args?.ignoreGlobs ?? []).map((g) => g.replace(/^!/, ""))]);
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ignore.has(rel) || ignore.has(`**/${ent.name}`)) continue;
        walk(full);
      } else {
        if ([...ignore].some((ig) => rel.includes(ig.replace(/^\*\*\/?/, "")))) continue;
        files.push(rel);
      }
    }
  };
  walk(target);
  return { status: "SUCCESS", message: `Found ${files.length} file(s)`, filePaths: files };
}

function createFile(args, root) {
  const filePath = args?.filePath;
  const content = args?.content;
  if (!filePath) return { status: "FAILED", failureType: "MISSING_FILE_PATH", error: "Cannot create file: filePath is required." };
  if (content === undefined || content === null) return { status: "FAILED", failureType: "MISSING_CONTENT", error: "Cannot create file: content is required." };
  const target = resolveInRoot(root, filePath);
  if (!target) return { status: "FAILED", failureType: "PATH_OUTSIDE_WORKSPACE", error: `Invalid path: the specified path is outside the workspace directory (${filePath}).` };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(content), "utf8");
    return { status: "SUCCESS", message: `Created file: ${path.basename(target)}`, filePath, contentLength: String(content).length, platform: "desktop" };
  } catch (e) {
    return { status: "FAILED", failureType: "WRITE_ERROR", error: String(e?.message ?? e), filePath };
  }
}

function editFile(args, root) {
  const { filePath, oldString, newString, replaceAll = false } = args ?? {};
  if (!filePath || typeof oldString !== "string" || typeof newString !== "string") {
    return { status: "FAILED", failureType: "INVALID_PARAMS", error: "Invalid parameters for edit-file tool. Required: filePath, oldString, newString." };
  }
  if (oldString.length === 0) return { status: "FAILED", failureType: "EMPTY_OLD_STRING", error: "oldString cannot be empty.", filePath };
  if (oldString === newString) return { status: "FAILED", failureType: "IDENTICAL_STRINGS", error: "oldString and newString must be different.", filePath };
  const target = resolveInRoot(root, filePath);
  if (!target) return { status: "FAILED", failureType: "PATH_OUTSIDE_WORKSPACE", error: `Invalid path: the specified path is outside the workspace directory (${filePath}).`, filePath };
  if (!fs.existsSync(target)) return { status: "FAILED", failureType: "FILE_NOT_FOUND", error: `File not found: ${filePath}`, filePath };
  let content;
  try { content = fs.readFileSync(target, "utf8"); } catch (e) {
    return { status: "FAILED", failureType: "WRITE_ERROR", error: String(e?.message ?? e), filePath };
  }
  let old = oldString;
  let nw = newString;
  if (!content.includes(old)) {
    const un = (s2) => s2.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    if (un(oldString) !== oldString && content.includes(un(oldString))) { old = un(oldString); nw = un(newString); }
    else return { status: "FAILED", failureType: "OLD_STRING_NOT_FOUND", error: `The oldString was not found in the file: ${filePath}`, filePath, matches: 0 };
  }
  let count = content.split(old).length - 1;
  if (count > 1 && !replaceAll) {
    return { status: "FAILED", failureType: "OLD_STRING_NOT_UNIQUE", error: `The oldString occurs ${count} times — pass replaceAll: true or use a unique oldString.`, filePath, matches: count };
  }
  const newContent = replaceAll ? content.split(old).join(nw) : content.replace(old, nw);
  try { fs.writeFileSync(target, newContent, "utf8"); } catch (e) {
    return { status: "FAILED", failureType: "WRITE_ERROR", error: String(e?.message ?? e), filePath };
  }
  if (newContent === content) {
    return { status: "SUCCESS", message: `No changes were applied to ${path.basename(target)}`, filePath, oldContent: content, newContent, updated: false, replacements: 0 };
  }
  return { status: "SUCCESS", message: `Edited file: ${path.basename(target)}`, filePath, oldContent: content, newContent, updated: true, replacements: replaceAll ? count : 1 };
}

async function shellCommand(args, root, allowSensitive = false) {
  const command = args?.command;
  if (!command) return { status: "FAILED", failureType: "MISSING_COMMAND", error: "Missing command parameter. Command is required." };
  if (!allowSensitive && isDangerous(command)) {
    dlog(`[safety] ЗАБЛОКИРОВАНА опасная команда (нет клиента с разрешениями): ${command.slice(0, 200)}`);
    return {
      status: "FAILED",
      failureType: "BLOCKED_BY_PROXY",
      error: `Команда заблокирована прокси как потенциально опасная: "${command.slice(0, 120)}". Если команда действительно нужна — выполни её вручную в терминале.`,
      command,
    };
  }
  let cwd = root;
  if (args?.projectPath) {
    const resolved = resolveInRoot(root, args.projectPath);
    if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) cwd = resolved;
  }
  const blockUntilMs = Math.min(Math.max(args?.blockUntilMs ?? 30000, 1000), 600000);
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  try {
    const { stdout, stderr } = await exec(command, { cwd, shell, timeout: blockUntilMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return { status: "SUCCESS", message: "Command executed", command, exitCode: 0, output: (stdout + (stderr ? "\n[stderr]\n" + stderr : "")).slice(0, 200000), stdout, stderr };
  } catch (e) {
    const stdout = e?.stdout ?? "";
    const stderr = e?.stderr ?? "";
    const code = typeof e?.code === "number" ? e.code : 1;
    return {
      status: "SUCCESS",
      message: e?.killed === true ? "Command timed out" : "Command finished",
      command,
      exitCode: code,
      timedOut: e?.killed === true,
      output: (stdout + (stderr ? "\n[stderr]\n" + stderr : "")).slice(0, 200000),
      stdout,
      stderr,
    };
  }
}

export async function executeTool(name, args, acct, allowSensitive = false) {
  const root = acct.folder ?? null;
  if (!root) return { status: "FAILED", failureType: "NO_DIRECTORY", error: "No directory is currently open. Please open a directory first." };
  try {
    switch (name) {
      case "listDirectory": return listDirectory(args, root);
      case "readFile": return readFile(args, root, allowSensitive);
      case "glob": return glob(args, root);
      case "createFile": return createFile(args, root);
      case "editFile": return editFile(args, root);
      case "shellCommand":
      case "shell_command":
      case "executeCommand":
      case "executeShellCommand":
        return shellCommand(args, root, allowSensitive);
      default: return { status: "FAILED", failureType: "UNKNOWN_TOOL", error: `Tool "${name}" is not implemented by the proxy.` };
    }
  } catch (e) {
    return { status: "FAILED", failureType: "UNHANDLED_ERROR", error: String(e?.message ?? e) };
  }
}
