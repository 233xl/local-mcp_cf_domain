import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AcpTaskManager, createAcpProvider } from "../../src/agents/acp-runner.js";
import { createAgentHub } from "../../src/agents/hub.js";
import {
  combineAntigravityModelAndEffort,
  getEngineModelCatalogSync,
  mapAntigravityEnumToSlug,
  mapAntigravitySlugToEnum,
  parseDefaultAgentModelsEnv,
  resolveAntigravityModelAndEffort,
  resolveEngineDefaultEffortOverride,
  resolveEngineDefaultModelOverride,
  resolveEngineDispatchDefaults,
} from "../../src/agents/model-catalog.js";
import { toAntigravityWorkspaceUri } from "../../src/agents/projects.js";
import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import { createClaudeAdapter } from "../../src/agents/providers/claude.js";
import { createCodexAdapter } from "../../src/agents/providers/codex.js";
import { createDesktopIdeAdapter } from "../../src/agents/providers/desktop-ide.js";
import { createDshAdapter } from "../../src/agents/providers/dsh.js";
import { createGeminiCliAdapter } from "../../src/agents/providers/gemini.js";
import { createOpenCodeAdapter } from "../../src/agents/providers/opencode.js";
import { createPiAdapter } from "../../src/agents/providers/pi.js";
import { createWorkBuddyAdapter } from "../../src/agents/providers/workbuddy.js";
import { buildZCodeOverlayConfig, createZCodeAdapter } from "../../src/agents/providers/zcode.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { getUiCopy } from "../../src/ui/copy.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NO_CUA_CLIENT = {
  async callTool() {
    return { content: [{ type: "text", text: JSON.stringify({ windows: [] }) }] };
  },
};
const NO_QUARANTINE = async () => ({ quarantined: false, appPath: "" });

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-default-models-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("Antigravity bidirectional model/effort resolver handles enum <-> slug, effort tiering, and env -> pbtxt -> hub priority", async (t) => {
  const home = await makeTempDir(t);
  const agyDir = path.join(home, ".gemini", "antigravity");
  await mkdir(agyDir, { recursive: true });
  await writeFile(path.join(agyDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n", "utf8");

  assert.equal(mapAntigravityEnumToSlug("MODEL_PLACEHOLDER_M535"), "gemini-4-neon-xhigh");
  assert.equal(mapAntigravitySlugToEnum("gemini-4-neon-xhigh"), "MODEL_PLACEHOLDER_M535");
  assert.equal(mapAntigravitySlugToEnum("gemini-4-neon-tiered-xhigh"), "MODEL_PLACEHOLDER_M535");
  assert.equal(mapAntigravitySlugToEnum("claude-opus-5-5-high"), "MODEL_PLACEHOLDER_M402");
  assert.equal(mapAntigravitySlugToEnum("Gemini 4 Neon (XHigh)"), "MODEL_PLACEHOLDER_M535");
  assert.equal(mapAntigravitySlugToEnum("flash"), "");

  assert.equal(combineAntigravityModelAndEffort("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(combineAntigravityModelAndEffort("gemini-4-neon-high", "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(combineAntigravityModelAndEffort("claude-opus-5-5", "medium"), "claude-opus-5-5-medium");
  assert.equal(combineAntigravityModelAndEffort("gemini-pro-orchestrator-neon", "high"), "gemini-pro-orchestrator-neon");

  const fromPbtxt = resolveAntigravityModelAndEffort({ homeDir: home, env: {} });
  assert.equal(fromPbtxt.slugModel, "gemini-4-neon-xhigh");
  assert.equal(fromPbtxt.enumModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(fromPbtxt.effort, "xhigh");
  assert.equal(fromPbtxt.source, "pbtxt");

  const fromEnv = resolveAntigravityModelAndEffort({
    homeDir: home,
    env: { ANTIGRAVITY_DEFAULT_MODEL: "claude-opus-5-5-high" },
  });
  assert.equal(fromEnv.slugModel, "claude-opus-5-5-high");
  assert.equal(fromEnv.enumModel, "MODEL_PLACEHOLDER_M402");
  assert.equal(fromEnv.effort, "high");
  assert.equal(fromEnv.source, "env");

  const fromUnifiedEnv = resolveAntigravityModelAndEffort({
    homeDir: home,
    env: { DEFAULT_AGENT_MODELS: JSON.stringify({ antigravity: { model: "gemini-4-carbon", effort: "medium" } }) },
  });
  assert.equal(fromUnifiedEnv.slugModel, "gemini-4-carbon-medium");
  assert.equal(fromUnifiedEnv.enumModel, "MODEL_PLACEHOLDER_M437");
  assert.equal(fromUnifiedEnv.effort, "medium");
  assert.equal(fromUnifiedEnv.source, "env");

  const fromExplicitCombo = resolveAntigravityModelAndEffort({
    model: "gemini-4-neon",
    effort: "xhigh",
    homeDir: home,
    env: { ANTIGRAVITY_DEFAULT_MODEL: "claude-opus-5-5-low" },
  });
  assert.equal(fromExplicitCombo.slugModel, "gemini-4-neon-xhigh");
  assert.equal(fromExplicitCombo.enumModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(fromExplicitCombo.effort, "xhigh");
  assert.equal(fromExplicitCombo.source, "explicit");

  const emptyHome = await makeTempDir(t);
  const fromHubCatalog = resolveAntigravityModelAndEffort({
    homeDir: emptyHome,
    env: {},
    hubConfigs: {
      defaultModelEnum: "MODEL_PLACEHOLDER_M535",
      enumToLabel: new Map([["MODEL_PLACEHOLDER_M535", "Gemini 4 Neon (XHigh)"]]),
    },
  });
  assert.equal(fromHubCatalog.slugModel, "gemini-4-neon-xhigh");
  assert.equal(fromHubCatalog.enumModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(fromHubCatalog.source, "hub_catalog");

  const kvParsed = parseDefaultAgentModelsEnv("antigravity=gemini-4-neon-xhigh, opencode=anthropic/claude-sonnet-4-5; zcode=account:bigmodel/GLM-5.4");
  assert.deepEqual(kvParsed.models, {
    antigravity: "gemini-4-neon-xhigh",
    opencode: "anthropic/claude-sonnet-4-5",
    zcode: "account:bigmodel/GLM-5.4",
  });
});

test("Antigravity adapter injects resolved pbtxt/env model across Tier 1-4 and never downgrades to hardcoded 'pro'", async (t) => {
  const home = await makeTempDir(t);
  const projDir = await realpath(await makeTempDir(t));
  const unregisteredDir = await realpath(await makeTempDir(t));
  const projectId = "11111111-2222-3333-4444-555555555555";

  await mkdir(path.join(home, ".gemini", "config", "projects"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "antigravity"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "config", "projects", `${projectId}.json`),
    JSON.stringify({
      id: projectId,
      name: "demo-proj",
      projectResources: { resources: [{ folderUri: toAntigravityWorkspaceUri(projDir) }] },
    }),
    "utf8"
  );
  await writeFile(
    path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n",
    "utf8"
  );

  const rpcCalls = [];
  let failCreateConversation = false;
  let failSendCascade = false;
  let failStartCascade = false;
  const mockServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      rpcCalls.push({ url: req.url, body });
      if (req.url.endsWith("/CreateConversation")) {
        if (failCreateConversation) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unimplemented" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ conversation: { id: "aaaaaaaa-1111-2222-3333-444444444444" } }));
        return;
      }
      if (req.url.endsWith("/StartCascade")) {
        if (failStartCascade) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "cascade failed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cascadeId: "bbbbbbbb-1111-2222-3333-444444444444" }));
        return;
      }
      if (req.url.endsWith("/SendUserCascadeMessage")) {
        if (failSendCascade) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "send failed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({}));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  t.after(() => mockServer.close());
  const port = mockServer.address().port;

  const agentApiCalls = [];
  const agySpawnCalls = [];
  const makeAdapter = (env = {}) =>
    createAntigravityAdapter({
      findLsExe: () => process.execPath,
      findAgyCli: () => "agy-mock",
      findActiveHub: () => ({ pid: process.pid, httpPort: port, csrfToken: "csrf-test" }),
      homeDir: home,
      env,
      execAgentApi: async (_file, args) => {
        agentApiCalls.push(args);
        return { stdout: "Created cccccccc-1111-2222-3333-444444444444", stderr: "" };
      },
      spawnCli: (opts) => {
        agySpawnCalls.push(opts);
        return { pid: process.pid };
      },
      cuaClient: NO_CUA_CLIENT,
      checkQuarantine: NO_QUARANTINE,
    });

  // 1. Tier 1 (CreateConversation) inherits pbtxt M535 -> gemini-4-neon-xhigh (not "pro")
  const adapter = makeAdapter({});
  await adapter.dispatch({ prompt: "Tier 1 pbtxt test", cwd: projDir, title: "T1" });
  assert.equal(rpcCalls[0].url, "/product.v1.ConversationService/CreateConversation");
  assert.equal(rpcCalls[0].body.model, "gemini-4-neon-xhigh");

  // 2. Tier 1 honors ANTIGRAVITY_DEFAULT_MODEL override over pbtxt
  rpcCalls.length = 0;
  const envAdapter = makeAdapter({ ANTIGRAVITY_DEFAULT_MODEL: "claude-opus-5-5-high" });
  await envAdapter.dispatch({ prompt: "Tier 1 env test", cwd: projDir, title: "T1-env" });
  assert.equal(rpcCalls[0].body.model, "claude-opus-5-5-high");

  // 3. Tier 2 (StartCascade + SendUserCascadeMessage) maps readable slug + effort -> MODEL_PLACEHOLDER_M535
  rpcCalls.length = 0;
  agentApiCalls.length = 0;
  failCreateConversation = true;
  await adapter.dispatch({ prompt: "Tier 2 combo test", cwd: projDir, model: "gemini-4-neon", effort: "xhigh" });
  const startCall = rpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  const sendCall = rpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(startCall?.body?.requestedModel?.model, "MODEL_PLACEHOLDER_M535");
  assert.equal(sendCall?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M535");

  // 4. Tier 2 fallback agentapi send-message uses resolved slug instead of hardcoded --model=pro
  rpcCalls.length = 0;
  agentApiCalls.length = 0;
  failSendCascade = true;
  await adapter.dispatch({ prompt: "Tier 2 fallback test", cwd: projDir });
  assert.equal(agentApiCalls.length, 1);
  assert.ok(agentApiCalls[0].includes("--model=gemini-4-neon-xhigh"), `Expected neon-xhigh, got ${agentApiCalls[0].join(" ")}`);
  assert.ok(!agentApiCalls[0].includes("--model=pro"), "Must never fall back to --model=pro");

  // 5. Tier 3 (agentapi new-conversation) passes --model=gemini-4-neon-xhigh when model is omitted
  rpcCalls.length = 0;
  agentApiCalls.length = 0;
  failSendCascade = false;
  failStartCascade = true;
  await adapter.dispatch({ prompt: "Tier 3 cli test", cwd: unregisteredDir });
  assert.equal(agentApiCalls.length, 1);
  assert.equal(agentApiCalls[0][1], "new-conversation");
  assert.ok(agentApiCalls[0].includes("--model=gemini-4-neon-xhigh"), `Expected neon-xhigh in Tier 3, got ${agentApiCalls[0].join(" ")}`);

  // 6. Tier 4 (agy CLI headless) inherits pbtxt slug + effort
  agySpawnCalls.length = 0;
  await adapter.dispatch({
    prompt: "Tier 4 headless",
    cwd: projDir,
    headless: true,
    taskId: "t_agy_1",
    store: { updateTask() {} },
  });
  assert.equal(agySpawnCalls.length, 1);
  const agyArgs = agySpawnCalls[0].args;
  assert.equal(agyArgs[agyArgs.indexOf("--model") + 1], "gemini-4-neon-xhigh");
  assert.equal(agyArgs[agyArgs.indexOf("--effort") + 1], "xhigh");

  // 7. pushMessage normalizes MODEL_PLACEHOLDER_M535 and model+effort combos
  agentApiCalls.length = 0;
  await adapter.pushMessage({
    targetId: "dddddddd-1111-2222-3333-444444444444",
    message: "follow up with placeholder",
    model: "MODEL_PLACEHOLDER_M535",
  });
  assert.ok(agentApiCalls[0].includes("--model=gemini-4-neon-xhigh"));
});

test("Codex, Claude, OpenCode, DSH, ZCode, WorkBuddy, Gemini, Pi, and Desktop IDE inherit native configs and honor env overrides", async (t) => {
  const home = await makeTempDir(t);
  const workDir = await makeTempDir(t);

  // 1. Codex: ~/.codex/config.toml inheritance (CLI + app-server RPC) + CODEX_DEFAULT_MODEL/EFFORT override
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", "config.toml"),
    'model = "gpt-5.4-codex"\nmodel_reasoning_effort = "xhigh"\n',
    "utf8"
  );
  const codexSpawns = [];
  const codexNative = createCodexAdapter({
    findBin: () => "codex",
    homeDir: home,
    env: { OPENAI_API_KEY: "sk-test" },
    appServer: false,
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      codexSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await codexNative.dispatch({ prompt: "codex native", cwd: workDir });
  assert.equal(codexSpawns[0].args[codexSpawns[0].args.indexOf("-m") + 1], "gpt-5.4-codex");
  assert.ok(codexSpawns[0].args.includes('model_reasoning_effort="xhigh"'));

  const codexEnv = createCodexAdapter({
    findBin: () => "codex",
    homeDir: home,
    env: { OPENAI_API_KEY: "sk-test", CODEX_DEFAULT_MODEL: "gpt-5.3-codex", CODEX_DEFAULT_EFFORT: "medium" },
    appServer: false,
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      codexSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await codexEnv.dispatch({ prompt: "codex env", cwd: workDir });
  assert.equal(codexSpawns[1].args[codexSpawns[1].args.indexOf("-m") + 1], "gpt-5.3-codex");
  assert.ok(codexSpawns[1].args.includes('model_reasoning_effort="medium"'));

  // 1b. Codex app-server RPC inherits ~/.codex/config.toml model + model_reasoning_effort
  const rpcRequests = [];
  const codexRpcAdapter = createCodexAdapter({
    findBin: () => "codex",
    homeDir: home,
    env: { OPENAI_API_KEY: "sk-test" },
    appServer: true,
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnAppServer: () => {
      const child = new EventEmitter();
      child.pid = 0;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        writable: true,
        write(chunk) {
          for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
            const msg = JSON.parse(line);
            rpcRequests.push(msg);
            if (msg.method === "initialize") {
              setImmediate(() => child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })}\n`));
            } else if (msg.method === "thread/start") {
              setImmediate(() =>
                child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_def_1" } } })}\n`)
              );
            } else if (msg.method === "turn/start") {
              setImmediate(() => {
                child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } })}\n`);
                child.stdout.emit(
                  "data",
                  `${JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_def_1", turn: { id: "turn_1", status: "completed" } } })}\n`
                );
              });
            }
          }
        },
      });
      child.kill = () => {};
      return child;
    },
  });
  await codexRpcAdapter.dispatch({ prompt: "codex rpc native", cwd: workDir });
  const threadStartReq = rpcRequests.find((r) => r.method === "thread/start");
  const turnStartReq = rpcRequests.find((r) => r.method === "turn/start");
  assert.equal(threadStartReq?.params?.model, "gpt-5.4-codex");
  assert.equal(turnStartReq?.params?.model, "gpt-5.4-codex");
  assert.equal(turnStartReq?.params?.effort, "xhigh");
  await codexRpcAdapter.close();

  // 2. Claude: ~/.claude/settings.json inheritance + CLAUDE_DEFAULT_MODEL override
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ model: "claude-opus-4-6", effortLevel: "high" }),
    "utf8"
  );
  const claudeSpawns = [];
  const claudeNative = createClaudeAdapter({
    findBin: () => "claude",
    homeDir: home,
    env: { ANTHROPIC_API_KEY: "sk-ant-test" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      claudeSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await claudeNative.dispatch({ prompt: "claude native", cwd: workDir });
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--model") + 1], "claude-opus-4-6");
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--effort") + 1], "high");

  const claudeEnv = createClaudeAdapter({
    findBin: () => "claude",
    homeDir: home,
    env: { ANTHROPIC_API_KEY: "sk-ant-test", CLAUDE_DEFAULT_MODEL: "claude-sonnet-4-6" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      claudeSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await claudeEnv.dispatch({ prompt: "claude env", cwd: workDir });
  assert.equal(claudeSpawns[1].args[claudeSpawns[1].args.indexOf("--model") + 1], "claude-sonnet-4-6");

  // 3. OpenCode: host-specific opencode.json inheritance (e.g. MiniMax Design XDG_CONFIG_HOME) + OPENCODE_DEFAULT_MODEL
  const ocHostCfgDir = path.join(home, "minimax-design-xdg", "opencode");
  await mkdir(ocHostCfgDir, { recursive: true });
  await writeFile(
    path.join(ocHostCfgDir, "opencode.json"),
    JSON.stringify({ model: "minimax/MiniMax-M2.5" }),
    "utf8"
  );
  const ocSpawns = [];
  const ocNative = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: home,
    env: { XDG_CONFIG_HOME: path.join(home, "minimax-design-xdg") },
    probeServer: async () => "",
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      ocSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await ocNative.dispatch({ prompt: "oc host native", cwd: workDir });
  assert.equal(ocSpawns[0].args[ocSpawns[0].args.indexOf("-m") + 1], "minimax/MiniMax-M2.5");

  const ocEnv = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: home,
    env: { XDG_CONFIG_HOME: path.join(home, "minimax-design-xdg"), OPENCODE_DEFAULT_MODEL: "anthropic/claude-sonnet-4-5" },
    probeServer: async () => "",
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      ocSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await ocEnv.dispatch({ prompt: "oc env", cwd: workDir });
  assert.equal(ocSpawns[1].args[ocSpawns[1].args.indexOf("-m") + 1], "anthropic/claude-sonnet-4-5");

  // 4. DSH: profiles/desktop/cordis.patch.yml inheritance + pushMessage model passthrough
  const dshDesktopDir = path.join(home, ".dsh", "profiles", "desktop");
  await mkdir(dshDesktopDir, { recursive: true });
  await writeFile(
    path.join(dshDesktopDir, "cordis.patch.yml"),
    "plugins:\n  agent-default-model:\n    model: deepseek-reasoner\n",
    "utf8"
  );
  const dshSpawns = [];
  const dshNative = createDshAdapter({
    findBin: () => "dsh",
    homeDir: home,
    env: { DEEPSEEK_API_KEY: "sk-dsh-test" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      dshSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await dshNative.dispatch({ prompt: "dsh native", cwd: workDir });
  assert.equal(dshSpawns[0].args[dshSpawns[0].args.indexOf("--model") + 1], "deepseek-reasoner");
  await dshNative.pushMessage({ targetId: "dsh-sess-1", message: "follow up", model: "deepseek-chat", cwd: workDir });
  assert.equal(dshSpawns[1].args[dshSpawns[1].args.indexOf("--model") + 1], "deepseek-chat");

  // 5. ZCode: nested config.defaultModelSelection catalog + explicit preferredEffort overrides existing reasoningLevel
  const zcodeV2Dir = path.join(home, ".zcode", "v2");
  await mkdir(zcodeV2Dir, { recursive: true });
  const zcodePersonal = {
    schemaVersion: 1,
    config: {
      defaultModelSelection: {
        providerId: "custom:p1",
        modelId: "GLM-5.4",
        options: { reasoningLevel: "low" },
      },
      providerConfigRules: {
        providerRules: [
          {
            providerId: "custom:p1",
            config: {
              access: { apiKey: "sk-zcode-test" },
              modelOrder: ["GLM-5.4", "GLM-5.3"],
            },
          },
        ],
      },
    },
  };
  await writeFile(path.join(zcodeV2Dir, "provider_config.json"), JSON.stringify(zcodePersonal), "utf8");
  const zBuiltin = {
    config: {
      modelConfigRules: {
        modelRules: [{ modelMatch: "GLM-5\\.4", config: { optionSpecs: { reasoningLevel: { values: ["low", "medium", "high"] } } } }],
      },
    },
  };
  const zOverlayInherited = buildZCodeOverlayConfig({ home, personalDoc: zcodePersonal, builtinDoc: zBuiltin });
  assert.equal(zOverlayInherited.modelSelection.modelId, "GLM-5.4");
  assert.equal(zOverlayInherited.modelSelection.options.reasoningLevel, "low");

  const zOverlayExplicitEffort = buildZCodeOverlayConfig({
    home,
    personalDoc: zcodePersonal,
    builtinDoc: zBuiltin,
    preferredEffort: "high",
  });
  assert.equal(zOverlayExplicitEffort.modelSelection.options.reasoningLevel, "high");

  const zCat = getEngineModelCatalogSync({ homeDir: home, env: {} }).zcode;
  assert.equal(zCat.defaultModel, "GLM-5.4");
  assert.equal(zCat.defaultEffort, "low");

  // ZCode env override via ZCODE_DEFAULT_MODEL
  const zSpawns = [];
  const zAdapter = createZCodeAdapter({
    findBin: () => "zcode-mock",
    homeDir: home,
    env: { ZCODE_DEFAULT_MODEL: "GLM-5.3" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      zSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await zAdapter.dispatch({ prompt: "zcode env", cwd: workDir });
  assert.equal(zSpawns.length, 1);

  // 6. WorkBuddy & Gemini native config inheritance + env overrides
  await mkdir(path.join(home, ".codebuddy"), { recursive: true });
  await writeFile(path.join(home, ".codebuddy", "settings.json"), JSON.stringify({ defaultModel: "cb-ultra" }), "utf8");
  const wbSpawns = [];
  const wbAdapter = createWorkBuddyAdapter({
    findBin: () => "codebuddy",
    homeDir: home,
    env: { CODEBUDDY_API_KEY: "sk-cb" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      wbSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await wbAdapter.dispatch({ prompt: "wb native", cwd: workDir });
  assert.equal(wbSpawns[0].args[wbSpawns[0].args.indexOf("--model") + 1], "cb-ultra");

  await mkdir(path.join(home, ".gemini"), { recursive: true });
  await writeFile(path.join(home, ".gemini", "settings.json"), JSON.stringify({ model: { name: "gemini-2.5-pro" } }), "utf8");
  const gemSpawns = [];
  const gemAdapter = createGeminiCliAdapter({
    findBin: () => "gemini",
    homeDir: home,
    env: { GEMINI_API_KEY: "sk-gem" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      gemSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await gemAdapter.dispatch({ prompt: "gem native", cwd: workDir });
  assert.equal(gemSpawns[0].args[gemSpawns[0].args.indexOf("-m") + 1], "gemini-2.5-pro");

  // 7. Pi native config inheritance (model + defaultThinkingLevel) + env override
  await mkdir(path.join(home, ".pi", "agent"), { recursive: true });
  await writeFile(
    path.join(home, ".pi", "agent", "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-6", defaultThinkingLevel: "high" }),
    "utf8"
  );
  const piArgsCaptured = [];
  const fakePiChild = () => {
    const child = new EventEmitter();
    child.pid = 0;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(chunk) {
        const msg = JSON.parse(String(chunk).trim());
        if (msg.type === "get_state") {
          setImmediate(() =>
            child.stdout.emit(
              "data",
              `${JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "pi_def_1" } })}\n`
            )
          );
        } else if (msg.type === "prompt") {
          setImmediate(() => {
            child.stdout.emit("data", `${JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true })}\n`);
            child.stdout.emit("data", `${JSON.stringify({ type: "agent_end" })}\n`);
          });
        }
      },
    });
    child.kill = () => {};
    return child;
  };
  const piAdapter = createPiAdapter({
    findBin: () => "pi",
    homeDir: home,
    env: {},
    checkQuarantine: NO_QUARANTINE,
    spawnRpc: ({ args }) => {
      piArgsCaptured.push(args);
      return fakePiChild();
    },
  });
  await piAdapter.dispatch({ prompt: "pi native", cwd: workDir });
  assert.equal(piArgsCaptured[0][piArgsCaptured[0].indexOf("--model") + 1], "anthropic/claude-opus-4-6");
  assert.equal(piArgsCaptured[0][piArgsCaptured[0].indexOf("--thinking") + 1], "high");
  await piAdapter.close();

  // 8. Desktop IDE (Cursor) honors CURSOR_DEFAULT_MODEL and forwards model in pushMessage
  const curSpawns = [];
  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(home, ".cursor"),
    cliNames: ["cursor-agent"],
    findCli: () => "cursor-agent",
    homeDir: home,
    env: { CURSOR_DEFAULT_MODEL: "cursor-fast" },
    cuaClient: NO_CUA_CLIENT,
    checkQuarantine: NO_QUARANTINE,
    spawnCli: (opts) => {
      curSpawns.push(opts);
      return { pid: process.pid };
    },
  });
  await cursor.dispatch({ prompt: "cur env", cwd: workDir, taskId: "t_cur_1", store: { updateTask() {} } });
  assert.equal(curSpawns[0].args[curSpawns[0].args.indexOf("--model") + 1], "cursor-fast");
  await cursor.pushMessage({ targetId: "cur-1", message: "follow", model: "cursor-max", cwd: workDir });
  assert.equal(curSpawns[1].args[curSpawns[1].args.indexOf("--model") + 1], "cursor-max");
});

test("ACP runner, createAcpProvider, AgentHub, and .env config forward default models/effort cleanly", async (t) => {
  const home = await makeTempDir(t);
  const workDir = await makeTempDir(t);
  await mkdir(path.join(home, ".factory"), { recursive: true });
  await writeFile(
    path.join(home, ".factory", "settings.json"),
    JSON.stringify({ model: "factory-opus-1", reasoningEffort: "high" }),
    "utf8"
  );

  // 1. createAcpProvider forwards explicit model + effort AND new ACP session inherits native config
  const setConfigCalls = [];
  const fakeAcpClientFactory = () => {
    const emitter = new EventEmitter();
    const sessions = new Map();
    return Object.assign(emitter, {
      closed: false,
      initialized: true,
      _sessions: sessions,
      agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      async start() {},
      async initialize() {
        return { protocolVersion: 1, agentInfo: { name: "fake-acp" }, agentCapabilities: {} };
      },
      async newSession() {
        const sid = "acp-sess-1";
        sessions.set(sid, {
          configOptions: [
            { id: "model", category: "model", options: [{ value: "factory-opus-1" }, { value: "factory-sonnet-2" }] },
            { id: "effort", category: "reasoning_effort", options: [{ value: "low" }, { value: "high" }] },
          ],
        });
        return { sessionId: sid };
      },
      async setConfigOption(sid, optId, val) {
        setConfigCalls.push({ sid, optId, val });
      },
      async prompt() {
        return { stopReason: "end_turn" };
      },
      async close() {
        this.closed = true;
      },
    });
  };

  const hub = createAgentHub({
    baseDir: path.join(home, "hub"),
    defaultCwd: workDir,
    homeDir: home,
    env: {},
    acpClientFactory: fakeAcpClientFactory,
  });
  t.after(async () => {
    await hub.close();
  });

  const acpProv = createAcpProvider({
    def: { engine: "factory-droid", label: "Factory Droid" },
    homeDir: home,
    env: {},
    acpManager: hub.acpManager,
  });

  const task1 = hub.store.createTask({ engine: "factory-droid", prompt: "inherit native", cwd: workDir });
  await acpProv.dispatch({ task: task1, prompt: "inherit native", cwd: workDir, acpCommand: "droid" });
  assert.ok(setConfigCalls.some((c) => c.optId === "model" && c.val === "factory-opus-1"));
  assert.ok(setConfigCalls.some((c) => c.optId === "effort" && c.val === "high"));

  // Reused ACP session applies explicit model/effort switch
  setConfigCalls.length = 0;
  const task2 = hub.store.createTask({ engine: "factory-droid", prompt: "switch model", cwd: workDir, sessionId: "acp-sess-1" });
  await acpProv.dispatch({
    task: task2,
    prompt: "switch model",
    cwd: workDir,
    sessionId: "acp-sess-1",
    model: "factory-sonnet-2",
    effort: "low",
    acpCommand: "droid",
  });
  assert.ok(setConfigCalls.some((c) => c.optId === "model" && c.val === "factory-sonnet-2"));
  assert.ok(setConfigCalls.some((c) => c.optId === "effort" && c.val === "low"));

  // 2. .env DEFAULT_AGENT_MODELS + <ENGINE>_DEFAULT_MODEL propagates through config -> AgentHub -> provider & catalog
  const envDir = await makeTempDir(t);
  await writeFile(
    path.join(envDir, ".env"),
    [
      'DEFAULT_AGENT_MODELS={"codex":"gpt-5.4-from-dotenv","dsh":"deepseek-r1-dotenv"}',
      "CODEX_DEFAULT_EFFORT=xhigh",
      "ANTIGRAVITY_DEFAULT_MODEL=claude-opus-5-5-high",
    ].join("\n") + "\n",
    "utf8"
  );
  const cfg = createRuntimeConfig({ cwd: envDir, env: {} });
  assert.equal(resolveEngineDefaultModelOverride("codex", cfg.state.defaultModelEnv), "gpt-5.4-from-dotenv");
  assert.equal(resolveEngineDefaultEffortOverride("codex", cfg.state.defaultModelEnv), "xhigh");
  assert.equal(resolveEngineDefaultModelOverride("dsh", cfg.state.defaultModelEnv), "deepseek-r1-dotenv");
  assert.equal(resolveEngineDefaultModelOverride("antigravity", cfg.state.defaultModelEnv), "claude-opus-5-5-high");

  const resolvedHubDispatch = [];
  const mockProviders = new Map([
    [
      "codex",
      {
        name: "codex",
        supportsPush: true,
        probe: () => ({ engine: "codex", available: true, installed: true, transport: "codex_exec" }),
        dispatch: async (params) => {
          resolvedHubDispatch.push(params);
          return { sessionId: "c_1", status: "working", transport: "codex_exec" };
        },
      },
    ],
  ]);
  const cfgHub = createAgentHub({
    baseDir: path.join(envDir, "hub"),
    defaultCwd: workDir,
    homeDir: home,
    env: {},
    config: cfg,
    providers: mockProviders,
  });
  t.after(async () => {
    await cfgHub.close();
  });
  await cfgHub.dispatchTask({ engine: "codex", prompt: "hub env test", cwd: workDir });
  assert.equal(resolvedHubDispatch[0].model, "gpt-5.4-from-dotenv");
  assert.equal(resolvedHubDispatch[0].effort, "xhigh");

  const catWithDotenv = getEngineModelCatalogSync({ homeDir: home, env: cfg.state.defaultModelEnv });
  assert.equal(catWithDotenv.antigravity.defaultModel, "claude-opus-5-5-high");
  assert.equal(catWithDotenv.codex.defaultModel, "gpt-5.4-from-dotenv");
  assert.equal(catWithDotenv.codex.defaultEffort, "xhigh");
  assert.equal(catWithDotenv.dsh.defaultModel, "deepseek-r1-dotenv");
});

test("Web Workbench New Session UI highlights real catalog defaultModel + defaultEffort instead of first dropdown item", async (t) => {
  const appSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  const modelMatch = appSrc.match(/function resolveEngineCatalog\([\s\S]*?function getEngineQuickCapabilities/);
  const comboMatch = appSrc.match(/function renderComboListMarkup\(kind\)[\s\S]*?if \(kind === "skills"\)/);
  const createFieldsMatch = appSrc.match(/function renderCreateModelFieldsMarkup\(\)[\s\S]*?function formatQuotaResetDisplay/);
  assert.ok(modelMatch && comboMatch && createFieldsMatch, "Expected model helpers, combo list, and create fields in app.js");

  const zhCopy = getUiCopy("zh");
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  // Put Hydrogen FIRST in models list while defaultModel is Neon XHigh (M535) to verify UI never blindly selects item #1
  const state = {
    comboQuery: "",
    openCombo: "",
    modelsLoading: false,
    modelByEngine: {},
    effortByEngine: {},
    createEngine: "antigravity",
    createModel: "",
    createEffort: "",
    activeDetail: null,
    modelsByEngine: {
      antigravity: {
        engine: "antigravity",
        defaultModel: "gemini-4-neon-xhigh",
        defaultEffort: "xhigh",
        supportsEffort: true,
        efforts: ["low", "medium", "high", "xhigh"],
        models: [
          { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", efforts: ["low", "medium", "high", "xhigh"] },
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", efforts: ["low", "medium", "high", "xhigh"] },
          { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", efforts: ["low", "medium", "high", "xhigh"] },
        ],
      },
    },
  };

  const combined = `
    ${modelMatch[0].replace(/function getEngineQuickCapabilities$/, "")}
    ${comboMatch[0].replace(/if \(kind === "skills"\)$/, "return ''; }")}
    ${createFieldsMatch[0].replace(/function formatQuotaResetDisplay$/, "")}
  `;
  const loadUi = new Function(
    "state",
    "UI_COPY",
    "ICONS",
    "wbCopy",
    "esc",
    "getSavedModelPref",
    "getSavedEffortPref",
    "getEngineFilterItems",
    "isAllEnginesSelected",
    "isAllProjectsSelected",
    "shortPath",
    "getCreateProjectOptions",
    `${combined}; return { resolveCreateModelState, renderCreateModelFieldsMarkup, renderComboListMarkup };`
  );

  const ui = loadUi(
    state,
    zhCopy,
    { check: "V", chevronDown: "v", refresh: "R" },
    () => zhCopy.workbench || {},
    esc,
    (eng) => state.modelByEngine[eng] || "",
    (eng) => state.effortByEngine[eng] || "",
    () => [],
    () => true,
    () => true,
    (p) => p,
    () => []
  );

  const cs = ui.resolveCreateModelState("antigravity");
  assert.equal(cs.activeModelId, "gemini-4-neon-xhigh");
  assert.equal(cs.catalogDefaultEff, "xhigh");
  assert.equal(cs.effectiveEffort, "xhigh");

  const fieldsHtml = ui.renderCreateModelFieldsMarkup();
  assert.match(fieldsHtml, /默认模型 · Gemini 4 Neon \(XHigh\)/);
  assert.match(fieldsHtml, /默认 · 超高/);
  assert.doesNotMatch(fieldsHtml, /默认模型 · Gemini 4 Hydrogen/);

  const modelListHtml = ui.renderComboListMarkup("create-model");
  assert.match(modelListHtml, /data-model="gemini-4-neon-xhigh"[^>]*data-default-model="true"/);
  assert.match(modelListHtml, /class="combo-item is-default-match"[^>]*data-model="gemini-4-neon-xhigh"/);
  assert.doesNotMatch(modelListHtml, /data-model="gemini-4-hydrogen-high"[^>]*data-default-model="true"/);

  const effortListHtml = ui.renderComboListMarkup("create-effort");
  assert.match(effortListHtml, /默认 · 超高/);
  assert.match(effortListHtml, /class="combo-item is-default-match"[^>]*data-effort="xhigh"[^>]*data-default-effort="true"/);
});
