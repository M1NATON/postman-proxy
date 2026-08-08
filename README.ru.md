# postman-proxy

Локальный прокси с OpenAI-совместимым API: позволяет любому OpenAI-совместимому клиенту (opencode, Cursor, свои скрипты) использовать Agent Mode Postman (Postbot) как модельный бэкенд. Без CLI и SDK — просто HTTP-мост между клиентом и шлюзом Postman.

> Неофициальный проект, не связан с Postman Inc. Ваши токены Postman остаются на вашей машине — они отправляются только на `gateway.postman.com`.

## Как это работает

```
opencode / любой OpenAI-совместимый клиент
        │  POST /v1/chat/completions
        ▼
postman-proxy (localhost:8317)
        │  gateway.postman.com/chat (аутентификация x-access-token)
        ▼
Postman Agent Mode (Postbot)
```

Прокси умеет:
- говорить по протоколу OpenAI Chat Completions (стрим и не-стрим),
- мапить вызовы тулов агента (чтение/правка файлов, терминал) в нативные тулы opencode,
- вести сессии диалога Postman по контексту клиента и восстанавливаться после зависших сессий,
- вести учёт использования по аккаунтам (квота, число запросов) в панели,
- поддерживать несколько аккаунтов с failover и включением/выключением каждого.

## Требования

- Node.js 18+ (fetch/AbortSignal)
- Аккаунт Postman Desktop с доступом к Agent Mode / Postbot (платный тариф)
- Ваш Postman `x-access-token` и workspace id

## Установка

1. Клонируйте — зависимости не нужны, это чистый Node.

2. Создайте `accounts.json` из шаблона:

   ```
   copy accounts.example.json accounts.json
   ```

   Впишите ваш Postman `x-access-token` (снифер в Postman Desktop: DevTools → сеть → `gateway.postman.com/chat` → заголовки запроса → `x-access-token`) и workspace id (UUID из адресной строки воркспейса). Файл в `.gitignore` и никогда не попадёт в гит.

3. Запустите прокси:

   ```
   node postman-proxy.mjs
   ```

   Панель: http://localhost:8317/ — аккаунты, модели, вкл/выкл, тест, готовые конфиги для клиентов.

4. Подключите клиент — готовые сниппеты для opencode, omnirouter, curl и python есть в панели. Для opencode:

```jsonc
// opencode.json
{
  "provider": {
    "postman": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Postman Agent",
      "options": {
        "baseURL": "http://localhost:8317/v1",
        "apiKey": "postman-proxy"
      },
      "models": {
        "GPT_56_SOL": { "name": "GPT_5.6_SOL", "limit": { "context": 1000000, "output": 32000 }, "reasoning": true },
        "CLAUDE_OPUS_48_BEDROCK": { "name": "CLAUDE_OPUS_4.8", "limit": { "context": 1000000, "output": 32000 }, "reasoning": true }
      }
    }
  }
}
```

## Конфигурация

### `.env` (необязательно, все значения имеют дефолты)

| Переменная | Описание |
| --- | --- |
| `POSTMAN_ACCESS_TOKEN` | используется для создания аккаунта по умолчанию, если `accounts.json` нет |
| `DEFAULT_WORKSPACE` | workspace id по умолчанию для аккаунтов без своего |
| `POSTMAN_USER_ID` / `POSTMAN_TEAM_ID` | ваши id в Postman для заголовка `referer` |
| `PROXY_API_KEY` | ключ, который должны слать клиенты (по умолчанию `postman-proxy`) |
| `PORT` | порт прослушивания (по умолчанию `8317`) |
| `DEBUG=1` | подробное логирование |

### Аккаунты

Поддерживается несколько аккаунтов: у каждого свой токен, workspace, модели, папка и опции (доступ в веб, auto-run, уровень мышления, failover). Аккаунты можно выключать без удаления — отключённые не участвуют в роутинге, `/v1/models` и failover. Управление — в панели или через API (`GET/POST /api/accounts`, `PUT/DELETE /api/accounts/:id`, `POST /api/accounts/:id/test`).

## Безопасность

- `accounts.json`, `.env`, `stats.json` и лог отладки в `.gitignore` — секреты не покидают вашу машину.
- Прокси блокирует чтение чувствительных файлов (`.env`, ключи, credentials) и опасные shell-команды по умолчанию.
- Токен Postman — это ваша сессионная учётка; относитесь к нему как к паролю. Если утёк — переавторизуйтесь в Postman Desktop, чтобы его перевыпустить.

## Тесты

```
node tests/smoke.mjs          # эндпоинты + чат (стрим и не-стрим)
node tests/smoke.mjs --deep   # дополнительно цикл тулов (тратит квоту)
```

## Лицензия

MIT
