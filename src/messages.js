// чистые утилиты работы с сообщениями: текст, flatten, ключ сессии
import crypto from "node:crypto";
import { dlogV } from "./config.js";

let visionWarned = false;

export function msgText(m) {
  if (typeof m?.content === "string") return m.content;
  const parts = m?.content ?? [];
  const out = [];
  for (const c of parts) {
    if (c?.type === "text" || c?.type === "input_text") out.push(c.text ?? "");
    else if (c?.type === "image_url" || c?.type === "image") {
      out.push("[image]");
      if (!visionWarned) {
        visionWarned = true;
        dlogV("WARN: изображение в запросе — Postman не поддерживает вложения, часть пропущена");
      }
    } else out.push("");
  }
  return out.join("\n");
}

export function flatten(messages) {
  return messages
    .map((m) => `<${m.role.toUpperCase()}>\n${msgText(m)}\n</${m.role.toUpperCase()}>`)
    .join("\n\n");
}

export function sessionKey(messages) {
  const first = messages.find((m) => m.role === "user");
  return crypto.createHash("sha1").update(msgText(first) || "empty").digest("hex");
}
