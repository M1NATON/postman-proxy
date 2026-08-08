// сборка payload для шлюза Postman + заголовки апстрима
import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, DEFAULT_WORKSPACE, POSTMAN_TEAM_ID, POSTMAN_USER_ID, QUERY_MAX } from "./config.js";
import { flatten, msgText, sessionKey } from "./messages.js";
import { convKeyFor, getConversation } from "./session.js";

export function buildRequest(openaiBody, acct, forceStateless = false) {
  const messages = openaiBody.messages ?? [];
  const key = sessionKey(messages);
  const convKey = convKeyFor(acct, key);
  const knownConv = forceStateless ? null : getConversation(convKey);

  const queryFull = knownConv
    ? msgText([...messages].reverse().find((m) => m.role === "user"))
    : flatten(messages);

  // шлюз Postman молча режет запросы длиннее 10000 символов (пустой ответ).
  // Обрезаем до 9500, сохраняя свежий контекст.
  const query = queryFull.length > QUERY_MAX
    ? `[предыдущий контекст обрезан из-за лимита шлюза]\n\n${queryFull.slice(-QUERY_MAX)}`
    : queryFull;

  const selectedModel = (acct.models ?? []).includes(openaiBody.model)
    ? openaiBody.model
    : (acct.models?.[0] ?? "GPT_56_SOL");

  const localMode = Boolean(acct.folder);
  const excludedCloud = ["readDatasetRunForScenario", "attachDatasetToScenario", "setDatasetInputMapping", "setDatasetInputLiteral", "clearDatasetInputMapping", "runFlowWithDataset", "getWebhookScripts", "updateWebhookBeforeRequestScript", "updateWebhookAfterResponseScript", "askUser"];
  const excludedLocal = ["readDatasetRunForScenario", "attachDatasetToScenario", "setDatasetInputMapping", "setDatasetInputLiteral", "clearDatasetInputMapping", "runFlowWithDataset", "askUser"];

  // тулы клиента (в т.ч. MCP-инструменты opencode) объявляем агенту как сторонние
  const thirdParty = {};
  if (Array.isArray(openaiBody.tools) && openaiBody.tools.length) {
    thirdParty.__client__ = {
      tools: openaiBody.tools.map((t) => ({
        name: t.function?.name,
        description: t.function?.description ?? "",
        parameters: t.function?.parameters ?? { type: "object" },
      })),
    };
  }

  let fileViewer = { type: "FILE_VIEWER_FOLDER", value: { path: null, isOpen: false, platform: "desktop", description: "No folder is currently opened in the file viewer.", projectOverview: null } };
  let agentsMd = { type: "AGENTS_MD", value: { agentsMdFileContent: null } };
  if (acct.folder) {
    const root = path.resolve(acct.folder);
    let topDirs = [], topFiles = [];
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory()) topDirs.push(ent.name);
        else topFiles.push(ent.name);
      }
    } catch { /* папка недоступна */ }
    fileViewer = {
      type: "FILE_VIEWER_FOLDER",
      value: {
        path: root,
        isOpen: true,
        platform: "desktop",
        description: `Selected folder: ${root}. All file operations will operate relative to this directory. Use paths like 'package.json', 'src/main.js', 'docs/README.md' relative to this location. Platform: desktop.`,
        projectOverview: { rootPath: root, topLevelDirectories: topDirs, topLevelFiles: topFiles, totalTopLevelItems: topDirs.length + topFiles.length },
      },
    };
    try {
      const mdPath = path.join(root, "AGENTS.md");
      if (fs.existsSync(mdPath)) {
        agentsMd = { type: "AGENTS_MD", value: { agentsMdFileContent: fs.readFileSync(mdPath, "utf8").slice(0, 20000) } };
      }
    } catch { /* нет AGENTS.md */ }
  }

  const payload = {
    input: {
      chatType: "USER_QUERY",
      query,
      toolResponse: "",
      useCase: null,
      conversationId: knownConv ?? null,
      agent: null,
      product: localMode ? "workspace_localmode_v12" : "workspace_v12",
      startedFrom: "CHAT_INPUT",
    },
    platform: "DESKTOP_WINDOWS",
    clientTools: {
      nativeToolsHash: localMode
        ? "clienttools-workspace_localmode_v12-desktop-win32-12.22.8-ui-260807-0900-828d6b3ed37b"
        : "clienttools-workspace_v12-desktop-win32-12.22.8-ui-260807-0900-f63534cca493",
      excludedTools: localMode ? excludedLocal : excludedCloud,
      thirdParty,
    },
    clientKBTerms: {
      nativeTermsHash: localMode
        ? "kbterms-workspace_localmode_v12-desktop-win32-12.22.8-ui-260807-0900-dbc2c7575e92"
        : "kbterms-workspace_v12-desktop-win32-12.22.8-ui-260807-0900-7c8bd65f52ba",
      excludedKBTerms: [],
    },
    mandatoryContext: { workspaceId: acct.workspaceId ?? DEFAULT_WORKSPACE },
    selectedContext: [],
    backgroundContext: [
      { type: "ACTIVE_ENVIRONMENT", value: null },
      { type: "ACTIVE_WORKSPACE", value: { name: acct.name, id: acct.workspaceId ?? DEFAULT_WORKSPACE } },
      fileViewer,
      agentsMd,
      { type: "VARIABLES_IN_SCOPE", value: [] },
      { type: "ENVIRONMENT_LIST", value: [] },
      { type: "COLLECTION_LIST", value: [] },
    ],
    availableSkills: [],
    devModeOptions: {
      selectedModel,
      isParallelToolCallingSupported: true,
      autoRun: Boolean(acct.options?.autoRun ?? false),
      supportsAskUser: false,
      supportsActionRecommendations: true,
      useThinkingModeIfAvailable: true,
      thinkingLevel: acct.options?.thinkingLevel ?? "medium",
      isLoopApprovalEnabled: true,
      enableWebAccess: Boolean(acct.options?.enableWebAccess ?? true),
    },
  };

  return { payload, key, convKey, hadConversation: Boolean(knownConv) };
}

export function upstreamHeaders(acct) {
  return {
    accept: "*/*",
    "accept-language": "ru",
    "content-type": "application/json",
    priority: "u=1, i",
    "x-access-token": acct.token ?? "",
    "x-app-version": APP_VERSION,
    "x-pstmn-req-service": "agent-mode-service",
    "user-agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Postman/${APP_VERSION} Electron/37.10.3 Safari/537.36`,
    referer: `https://desktop.postman.com/?desktopVersion=${APP_VERSION}&userId=${POSTMAN_USER_ID}&teamId=${POSTMAN_TEAM_ID}&region=us`,
    "sec-ch-ua": '"Not)A;Brand";v="8", "Chromium";v="138"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-site",
  };
}
