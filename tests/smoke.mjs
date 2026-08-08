// Smoke-тест прокси: node tests/smoke.mjs [--deep]
// --deep  — дополнительно гоняет цикл тулов и MCP-проброс (тратит квоту)
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "http://localhost:8317";
const DEEP = process.argv.includes("--deep");

let failures = 0;

function check(name, cond, extra = "") {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.log(`  ✗ ${name} ${extra}`); }
}

async function main() {
  console.log("1. Эндпоинты");
  for (const [path, opts] of [
    ["/v1/models", {}],
    ["/", {}],
    ["/api/accounts", {}],
    ["/api/stats", {}],
    ["/api/activity", {}],
  ]) {
    const r = await fetch(BASE + path, opts);
    check(`${path} → ${r.status}`, r.status === 200);
  }

  console.log("2. Чат (не-стрим)");
  const r1 = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "GPT_56_SOL", messages: [{ role: "user", content: "скажи привет одним словом" }] }),
  });
  const j1 = await r1.json();
  const text1 = j1.choices?.[0]?.message?.content ?? "";
  check("ответ не пустой", r1.status === 200 && text1.length > 0, `status=${r1.status} content="${text1.slice(0, 50)}"`);

  console.log("3. Чат (стрим)");
  const r2 = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "GPT_56_SOL", stream: true, messages: [{ role: "user", content: "скажи привет одним словом" }] }),
  });
  const body2 = await r2.text();
  check("SSE содержит [DONE]", body2.includes("[DONE]"));
  check("SSE содержит текст", /"content":"[^"]+"/.test(body2));

  if (DEEP) {
    console.log("4. Цикл тулов + MCP-проброс");
    const tools = [
      { type: "function", function: { name: "read", description: "read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
      { type: "function", function: { name: "mcp__ctx__docs", description: "query docs", parameters: { type: "object", properties: { q: { type: "string" } } } } },
    ];
    let messages = [{ role: "user", content: "прочитай файл postman-proxy.mjs (первые 100 строк) и кратко опиши" }];
    let rounds = 0;
    let finalText = "";
    while (rounds < 8) {
      rounds++;
      const r = await fetch(BASE + "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "GPT_56_SOL", stream: true, tools, messages }),
      });
      const body = await r.text();
      let text = "";
      const calls = [];
      for (const ev of body.split("\n\n").filter((e) => e.startsWith("data:")).map((e) => e.slice(5).trim()).filter((e) => e && e !== "[DONE]")) {
        const d = JSON.parse(ev).choices?.[0]?.delta ?? {};
        if (d.content) text += d.content;
        if (d.tool_calls) for (const tc of d.tool_calls) calls.push({ id: tc.id, name: tc.function?.name, args: tc.function?.arguments });
      }
      if (text) { finalText = text; break; }
      if (!calls.length) break;
      messages.push({ role: "assistant", content: null, tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) });
      for (const c of calls) {
        messages.push({ role: "tool", tool_call_id: c.id, content: c.name.startsWith("mcp_") ? "docs: Express uses app.get(path, handler)" : "file contents: postman-proxy.mjs entry imports src/http.js" });
      }
    }
    check("тулы исполнены и получен финальный текст", finalText.length > 0, `rounds=${rounds}`);
  }

  console.log(failures === 0 ? "\n✅ ВСЕ ТЕСТЫ ПРОЙДЕНЫ" : `\n❌ ПРОВАЛЕНО: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

// ждём поднятия прокси
async function waitUp() {
  for (let i = 0; i < 20; i++) {
    try { const r = await fetch(BASE + "/v1/models"); if (r.ok) return true; } catch { /* ещё стартует */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

if (process.argv.includes("--spawn")) {
  const child = spawn(process.execPath, ["postman-proxy.mjs"], { cwd: DIR, stdio: "ignore" });
  const ok = await waitUp();
  if (!ok) { console.error("прокси не поднялся"); process.exit(1); }
  await main();
  child.kill();
} else {
  if (!(await waitUp())) { console.error("прокси не отвечает на 8317 — запусти node postman-proxy.mjs"); process.exit(1); }
  await main();
}
