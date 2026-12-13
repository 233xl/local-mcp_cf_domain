import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import { killProcessTree, resolveCliInvocation } from "../process-utils.js";
import { sanitizeSensitiveText } from "../store.js";
import { createTaskDiskLogger } from "../task-log.js";
import { PLATFORM } from "./bin-resolve.js";

const require = createRequire(import.meta.url);
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const BRIDGE_PROVIDER_ID = "localmcp-coding-plan-cli";

/**
 * Generate a standard ZCode Desktop session ID (`session_<32hex>`).
 */
export function generateZCodeSessionId() {
  return `session_${randomBytes(16).toString("hex")}`;
}

/**
 * Compute ZCode's internal builtin config revision string (`zcode-builtin:<rev>:<sha256(resolvedPath)>`)
 * required by `provider/updateAccountConfig`'s `basedOnZCodeBuiltinRevision` validation.
 */
export function computeZCodeBuiltinRevision(builtinPath, builtinDoc) {
  const rev = Number(builtinDoc?.revision);
  if (!builtinPath || !Number.isFinite(rev)) return "";
  const pathHash = createHash("sha256").update(path.resolve(builtinPath)).digest("hex");
  return `zcode-builtin:${rev}:${pathHash}`;
}

let cachedSqliteSync;

function getSqliteSync() {
  if (cachedSqliteSync !== undefined) return cachedSqliteSync;
  try {
    cachedSqliteSync = require("node:sqlite");
  } catch {
    cachedSqliteSync = null;
  }
  return cachedSqliteSync;
}

function readJsonFileSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolve a ZCode shim (such as ~/.zcode/cli-shim/entry.cjs) or symlink to its underlying entrypoint.
 */
export function resolveZCodeEntryTarget(bin) {
  if (!bin) return "";
  let resolved = String(bin).trim();
  try {
    if (existsSync(resolved)) resolved = realpathSync(resolved);
  } catch {}
  if (/entry\.cjs$/i.test(resolved) && existsSync(resolved)) {
    try {
      const raw = readFileSync(resolved, "utf8");
      const m = raw.match(/require\(\s*['"]([^'"]+zcode\.cjs)['"]\s*\)/i);
      if (m?.[1] && existsSync(m[1])) return m[1];
    } catch {}
  }
  return resolved;
}

/**
 * Return true when the target ZCode executable supports the `app-server --stdio` NDJSON RPC protocol.
 */
export function supportsZCodeAppServer(bin) {
  const entry = resolveZCodeEntryTarget(bin);
  if (!entry || !existsSync(entry)) return false;
  try {
    const st = statSync(entry);
    if (/\.(?:cjs|mjs|js)$/i.test(entry)) {
      if (st.size >= 512 * 1024) {
        return (
          /(?:^|[\\/])zcode\.cjs$/i.test(entry) ||
          existsSync(path.join(path.dirname(entry), ".node-bundle-meta.json"))
        );
      }
      const raw = readFileSync(entry, "utf8");
      return raw.includes("app-server");
    }
    const base = path.basename(entry).toLowerCase();
    if (base === "zcode" || base === "zcode.exe" || base === "zcode-agent" || base === "zcode-agent.exe") {
      if (st.size >= 512 * 1024) return true;
      const raw = readFileSync(entry, "utf8");
      return raw.includes("app-server");
    }
  } catch {}
  return false;
}

/**
 * Find the highest-revision cached `zcode-builtin.json` under ~/.zcode/v2/runtime/provider.
 */
export function findLatestCachedZCodeBuiltinConfig(home) {
  if (!home) return "";
  const runtimeRoot = path.join(home, ".zcode", "v2", "runtime", "provider");
  if (!existsSync(runtimeRoot)) return "";
  let bestPath = "";
  let bestRevision = -1;
  let bestMtime = 0;
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name === "zcode-builtin.json") {
        try {
          const st = statSync(full);
          const doc = JSON.parse(readFileSync(full, "utf8"));
          const rev = Number(doc?.revision) || 0;
          if (rev > bestRevision || (rev === bestRevision && st.mtimeMs > bestMtime)) {
            bestRevision = rev;
            bestMtime = st.mtimeMs;
            bestPath = full;
          }
        } catch {}
      }
    }
  };
  walk(runtimeRoot, 0);
  return bestPath;
}

/**
 * Locate ZCode's `zcode-builtin.json` across runtime cache, bundled app resources, and platform defaults.
 */
export function resolveZCodeBuiltinConfigPath(bin, home, env = process.env) {
  const cached = findLatestCachedZCodeBuiltinConfig(home);
  if (cached) return cached;
  const candidates = [];
  const entry = resolveZCodeEntryTarget(bin);
  if (entry) {
    const binDir = path.dirname(entry);
    candidates.push(
      path.join(binDir, "provider", "zcode-builtin.json"),
      path.resolve(binDir, "..", "config", "provider", "zcode-builtin.json"),
      path.resolve(binDir, "../../../../../config/provider/zcode-builtin.json")
    );
  }
  if (PLATFORM === "darwin") {
    candidates.push("/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json");
  } else if (PLATFORM === "win32") {
    const progFiles = env?.ProgramFiles || "C:\\Program Files";
    const localAppData = env?.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
    candidates.push(path.join(progFiles, "ZCode", "resources", "config", "provider", "zcode-builtin.json"));
    if (localAppData) {
      candidates.push(path.join(localAppData, "Programs", "ZCode", "resources", "config", "provider", "zcode-builtin.json"));
    }
  }
  return candidates.find((p) => p && existsSync(p)) || "";
}

function getBuiltinTemplateModelIds(builtinDoc, templateId) {
  const templates = builtinDoc?.config?.providerConfigRules?.templateRules;
  if (Array.isArray(templates)) {
    const hit = templates.find((r) => r?.templateId === templateId);
    const ids = hit?.config?.builtinModelIds;
    if (Array.isArray(ids) && ids.length > 0) {
      return ids.filter((x) => typeof x === "string" && x.trim());
    }
  }
  const rules = builtinDoc?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    const hit = rules.find(
      (r) =>
        r?.providerId === "account:bigmodel-individual-coding-plan" ||
        r?.providerId === "account:zai-individual-coding-plan"
    );
    const ids = hit?.config?.builtinModelIds || hit?.config?.modelOrder;
    if (Array.isArray(ids) && ids.length > 0) {
      return ids.filter((x) => typeof x === "string" && x.trim());
    }
  }
  return ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"];
}

function resolveModelReasoningLevels(builtinDoc, modelId) {
  const cleanId = String(modelId || "").trim();
  if (!cleanId || !builtinDoc?.config?.modelConfigRules) return [];
  const rules = Array.isArray(builtinDoc.config.modelConfigRules.modelRules)
    ? builtinDoc.config.modelConfigRules.modelRules
    : [];
  let values = [];
  for (const rule of rules) {
    const pattern = typeof rule?.modelMatch === "string" ? rule.modelMatch.trim() : "";
    if (!pattern) continue;
    try {
      const re = new RegExp(`^(?:${pattern})$`, "i");
      if (!re.test(cleanId)) continue;
      const spec = rule?.config?.optionSpecs?.reasoningLevel;
      if (Array.isArray(spec?.values) && spec.values.length > 0) {
        values = spec.values.filter((v) => typeof v === "string" && v.trim());
      }
    } catch {}
  }
  return values;
}

function attachDefaultReasoningLevel(selection, { builtinDoc, preferredEffort = "" } = {}) {
  if (!selection?.providerId || !selection?.modelId) return selection;
  const supported = resolveModelReasoningLevels(builtinDoc, selection.modelId);
  if (supported.length === 0) return selection;
  const pref = String(preferredEffort || "").trim().toLowerCase();
  const matchedPref = pref ? supported.find((v) => v.toLowerCase() === pref) : "";
  if (matchedPref) {
    return {
      ...selection,
      options: {
        ...(selection.options || {}),
        reasoningLevel: matchedPref,
      },
    };
  }
  const existing = String(selection.options?.reasoningLevel || "").trim();
  if (existing && supported.includes(existing)) return selection;
  const chosen =
    supported.find((v) => v === "low") ||
    supported.find((v) => v === "medium") ||
    supported.find((v) => v === "enabled") ||
    supported.find((v) => v === "high") ||
    supported[0];
  if (!chosen) return selection;
  return {
    ...selection,
    options: {
      ...(selection.options || {}),
      reasoningLevel: chosen,
    },
  };
}

function readBigModelCodingPlanBridge(home, builtinDoc) {
  const v2ConfigDoc = readJsonFileSafe(path.join(home, ".zcode", "v2", "config.json"));
  const providerMap = v2ConfigDoc?.provider;
  if (!providerMap || typeof providerMap !== "object") return null;

  const bm = providerMap["builtin:bigmodel-coding-plan"] || providerMap["builtin:zai-coding-plan"];
  const apiKey = typeof bm?.options?.apiKey === "string" ? bm.options.apiKey.trim() : "";
  if (!bm?.enabled || !apiKey || apiKey.startsWith("enc:")) {
    return null;
  }
  const baseUrl = typeof bm?.options?.baseURL === "string" ? bm.options.baseURL.trim() : "";
  const isZai = /z\.ai/i.test(baseUrl) || (!providerMap["builtin:bigmodel-coding-plan"] && Boolean(providerMap["builtin:zai-coding-plan"]));
  const templateId = isZai ? "zai-api" : "bigmodel-api";
  const modelIds = getBuiltinTemplateModelIds(builtinDoc, templateId);
  return {
    providerId: BRIDGE_PROVIDER_ID,
    desktopProviderId: isZai ? "account:zai-individual-coding-plan" : "account:bigmodel-individual-coding-plan",
    templateId,
    providerName: isZai ? "Z.ai Coding Plan (CLI)" : "BigModel Coding Plan (CLI)",
    apiKey,
    modelIds,
  };
}

function isAccountCodingPlanProvider(providerId) {
  return (
    providerId === "builtin:bigmodel-coding-plan" ||
    providerId === "builtin:zai-coding-plan" ||
    providerId === "account:bigmodel-individual-coding-plan" ||
    providerId === "account:zai-individual-coding-plan"
  );
}

function resolveModelSelectionCandidate({ rawModel, codingProviderId, codingModelIds, providerRules }) {
  const trimmed = String(rawModel || "").trim();
  if (!trimmed) return null;
  const [mainPart, reasoningPart] = trimmed.split("$");
  const cleanMain = String(mainPart || "").trim();
  const options = reasoningPart?.trim() ? { options: { reasoningLevel: reasoningPart.trim() } } : {};
  if (!cleanMain) return null;

  if (cleanMain.includes("/")) {
    const idx = cleanMain.indexOf("/");
    let providerId = cleanMain.slice(0, idx).trim();
    let modelId = cleanMain.slice(idx + 1).trim();
    if (isAccountCodingPlanProvider(providerId) && codingProviderId) {
      providerId = codingProviderId;
      modelId =
        codingModelIds.find((id) => id.toLowerCase() === modelId.toLowerCase()) ||
        codingModelIds[0] ||
        modelId;
    }
    if (providerId && modelId) {
      return { providerId, modelId, ...options };
    }
    return null;
  }

  if (/^glm-/i.test(cleanMain) && codingProviderId) {
    const canonical =
      codingModelIds.find((id) => id.toLowerCase() === cleanMain.toLowerCase()) || codingModelIds[0];
    if (canonical) return { providerId: codingProviderId, modelId: canonical, ...options };
  }

  for (const rule of providerRules || []) {
    const pid = String(rule?.providerId || "").trim();
    const candidates = [
      ...(Array.isArray(rule?.config?.modelOrder) ? rule.config.modelOrder : []),
      ...(Array.isArray(rule?.config?.personalModelIds) ? rule.config.personalModelIds : []),
    ];
    const match = candidates.find((m) => typeof m === "string" && m.toLowerCase() === cleanMain.toLowerCase());
    if (pid && match) {
      return { providerId: pid, modelId: match, ...options };
    }
  }
  return null;
}

function lookupRecentZCodeDesktopModel(homeDir, preferredProviderId = "") {
  if (!homeDir) return null;
  const tasksDbPath = path.join(homeDir, ".zcode", "v2", "tasks-index.sqlite");
  if (!existsSync(tasksDbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(tasksDbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT model, meta_json FROM tasks WHERE deleted = 0 AND model IS NOT NULL AND model != '' ORDER BY updated_at DESC LIMIT 16"
      )
      .all();
    const matchPrefix = preferredProviderId ? `${preferredProviderId}/` : "";
    for (const row of rows) {
      const m = String(row.model || "").trim();
      if (!m || m.startsWith(`${BRIDGE_PROVIDER_ID}/`)) continue;
      if (matchPrefix && !m.startsWith(matchPrefix)) continue;
      let thoughtLevel = "";
      if (row.meta_json) {
        try {
          const parsed = JSON.parse(row.meta_json);
          if (typeof parsed?.thoughtLevel === "string" && parsed.thoughtLevel.trim()) {
            thoughtLevel = parsed.thoughtLevel.trim();
          }
        } catch {}
      }
      return { model: m, thoughtLevel };
    }
  } catch {
    // Optional tasks-index lookup.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return null;
}

/**
 * Build a temporary personal provider config overlay (for legacy CLI `-p`) or native account-provider
 * runtime auth (for `app-server --stdio` via `provider/updateAccountConfig` + `interaction/requestProviderRuntimeHeaders`)
 * without mutating `~/.zcode/v2/provider_config.json`.
 */
export function buildZCodeOverlayConfig({
  rawModel = "",
  sessionModel = "",
  preferredEffort = "",
  home,
  personalDoc,
  builtinDoc,
  builtinPath = "",
  preferNativeAccountAuth = false,
} = {}) {
  const basePersonalDoc =
    personalDoc && typeof personalDoc === "object"
      ? personalDoc
      : { schemaVersion: 1, config: { providerOrder: [], providerConfigRules: { providerRules: [] }, modelConfigRules: {} } };
  const personalConfig = basePersonalDoc.config && typeof basePersonalDoc.config === "object" ? basePersonalDoc.config : null;
  if (!personalConfig) return null;

  const existingRules = Array.isArray(personalConfig?.providerConfigRules?.providerRules)
    ? [...personalConfig.providerConfigRules.providerRules]
    : [];
  const existingOrder = Array.isArray(personalConfig?.providerOrder)
    ? [...personalConfig.providerOrder]
    : [];

  const existingCodingRule = existingRules.find(
    (r) =>
      (r?.templateId === "bigmodel-api" || r?.templateId === "zai-api") &&
      typeof r?.config?.access?.apiKey === "string" &&
      r.config.access.apiKey.trim() &&
      !r.config.access.apiKey.startsWith("enc:")
  );

  const bridge = existingCodingRule ? null : readBigModelCodingPlanBridge(home, builtinDoc);
  const builtinRevision =
    preferNativeAccountAuth && bridge ? computeZCodeBuiltinRevision(builtinPath, builtinDoc) : "";
  const useNativeAccountProvider = Boolean(preferNativeAccountAuth && bridge && builtinRevision);

  const codingProviderId = existingCodingRule
    ? String(existingCodingRule.providerId)
    : useNativeAccountProvider
    ? bridge.desktopProviderId
    : bridge?.providerId || "";
  const desktopProviderId = existingCodingRule
    ? existingCodingRule.templateId === "zai-api"
      ? "account:zai-individual-coding-plan"
      : "account:bigmodel-individual-coding-plan"
    : bridge?.desktopProviderId || "";
  const codingModelIds = existingCodingRule
    ? getBuiltinTemplateModelIds(builtinDoc, existingCodingRule.templateId)
    : bridge?.modelIds || ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"];

  let nextRules = existingRules;
  let nextOrder = existingOrder;
  let mutated = false;
  let accountAuth = null;

  if (useNativeAccountProvider && bridge) {
    accountAuth = {
      providerId: bridge.desktopProviderId,
      apiKey: bridge.apiKey,
      updateParams: {
        revision: `localmcp-account-${Date.now()}`,
        basedOnZCodeBuiltinRevision: builtinRevision,
        providers: {
          [bridge.desktopProviderId]: {
            access: { type: "zhipu-account", entitled: true },
          },
        },
        states: {
          [bridge.desktopProviderId]: {
            availability: "available",
            entitled: true,
            current: true,
          },
        },
      },
    };
  } else if (bridge) {
    nextRules = [
      ...existingRules.filter((r) => r?.providerId !== bridge.providerId),
      {
        providerId: bridge.providerId,
        templateId: bridge.templateId,
        providerName: bridge.providerName,
        config: {
          group: "standard-personal",
          access: {
            type: "zhipu-coding-plan-api-key",
            apiKey: bridge.apiKey,
          },
          personalModelIds: [],
          modelOrder: bridge.modelIds,
        },
      },
    ];
    nextOrder = [bridge.providerId, ...existingOrder.filter((id) => id !== bridge.providerId)];
    mutated = true;
  }

  let effectiveEffort = String(preferredEffort || "").trim();
  let selection =
    resolveModelSelectionCandidate({
      rawModel,
      codingProviderId,
      codingModelIds,
      providerRules: nextRules,
    }) ||
    resolveModelSelectionCandidate({
      rawModel: sessionModel,
      codingProviderId,
      codingModelIds,
      providerRules: nextRules,
    });

  if (!selection && personalConfig.defaultModelSelection?.providerId && personalConfig.defaultModelSelection?.modelId) {
    const defPid = String(personalConfig.defaultModelSelection.providerId).trim();
    const defMid = String(personalConfig.defaultModelSelection.modelId).trim();
    if (isAccountCodingPlanProvider(defPid) && codingProviderId) {
      const canonical =
        codingModelIds.find((id) => id.toLowerCase() === defMid.toLowerCase()) || codingModelIds[0] || defMid;
      selection = {
        providerId: codingProviderId,
        modelId: canonical,
        ...(personalConfig.defaultModelSelection.options
          ? { options: personalConfig.defaultModelSelection.options }
          : {}),
      };
    } else {
      selection = {
        providerId: defPid,
        modelId: defMid,
        ...(personalConfig.defaultModelSelection.options
          ? { options: personalConfig.defaultModelSelection.options }
          : {}),
      };
    }
  }

  if (!selection && codingProviderId) {
    const recentDesktop = lookupRecentZCodeDesktopModel(home, desktopProviderId || codingProviderId);
    if (recentDesktop?.model) {
      selection = resolveModelSelectionCandidate({
        rawModel: recentDesktop.model,
        codingProviderId,
        codingModelIds,
        providerRules: nextRules,
      });
      if (selection && !effectiveEffort && recentDesktop.thoughtLevel) {
        effectiveEffort = recentDesktop.thoughtLevel;
      }
    }
  }

  if (!selection && codingProviderId) {
    const settingDoc = readJsonFileSafe(path.join(home, ".zcode", "v2", "setting.json"));
    const selectedBigModelKey = String(settingDoc?.modelProviderFamilySelectedKeys?.bigmodel || "");
    if (!settingDoc || selectedBigModelKey.includes("bigmodel-coding-plan") || bridge || existingCodingRule) {
      const preferredModel =
        codingModelIds.find((id) => id === "GLM-5.4") ||
        codingModelIds.find((id) => id === "GLM-5.3") ||
        codingModelIds[0];
      if (preferredModel) {
        selection = { providerId: codingProviderId, modelId: preferredModel };
      }
    }
  }

  if (selection) {
    selection = attachDefaultReasoningLevel(selection, { builtinDoc, preferredEffort: effectiveEffort });
  }

  const desktopModel = selection
    ? selection.providerId === BRIDGE_PROVIDER_ID && desktopProviderId
      ? `${desktopProviderId}/${selection.modelId}`
      : `${selection.providerId}/${selection.modelId}`
    : "";

  if (useNativeAccountProvider) {
    return {
      overlayDoc: null,
      modelSelection: selection,
      desktopModel,
      bridgedCodingPlan: false,
      nativeAccountAuth: true,
      accountAuth,
    };
  }

  if (!mutated && !selection) {
    return {
      overlayDoc: null,
      modelSelection: null,
      desktopModel: "",
      bridgedCodingPlan: false,
      nativeAccountAuth: false,
      accountAuth: null,
    };
  }

  const overlayDoc = {
    schemaVersion: basePersonalDoc.schemaVersion || 1,
    config: {
      ...personalConfig,
      ...(mutated
        ? {
            providerOrder: nextOrder,
            providerConfigRules: {
              ...(personalConfig.providerConfigRules || {}),
              providerRules: nextRules,
            },
          }
        : {}),
      ...(selection ? { defaultModelSelection: selection } : {}),
    },
  };

  return {
    overlayDoc,
    modelSelection: selection,
    desktopModel,
    bridgedCodingPlan: Boolean(bridge),
    nativeAccountAuth: false,
    accountAuth: null,
  };
}

/**
 * Prepare ZCode runtime environment variables (`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` and
 * `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`) plus resolved `modelSelection`, native `accountAuth`
 * (when running over `app-server --stdio`), and temp-file cleanup callback.
 */
export function prepareZCodeCliRuntime({
  bin,
  home,
  baseEnv,
  model = "",
  sessionModel = "",
  preferredEffort = "",
  preferNativeAccountAuth = false,
  skipOverlay = false,
} = {}) {
  const isNodeBundle = /\.(?:cjs|mjs|js)$/i.test(String(bin || ""));
  if (skipOverlay) {
    return {
      env: undefined,
      hasCustomEnv: false,
      usesConfigModelSelection: isNodeBundle,
      modelSelection: null,
      desktopModel: "",
      accountAuth: null,
      cleanup: () => {},
    };
  }
  const effectiveHome = home || os.homedir();
  const srcEnv = baseEnv || process.env;
  const builtinPath =
    String(srcEnv?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || "").trim() ||
    resolveZCodeBuiltinConfigPath(bin, effectiveHome, srcEnv);
  const personalPath =
    String(srcEnv?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || "").trim() ||
    path.join(effectiveHome, ".zcode", "v2", "provider_config.json");

  const personalDoc = readJsonFileSafe(personalPath);
  const builtinDoc = readJsonFileSafe(builtinPath);
  const hasV2Config = existsSync(path.join(effectiveHome, ".zcode", "v2", "config.json"));

  if (!personalDoc && !hasV2Config) {
    return {
      env: undefined,
      hasCustomEnv: false,
      usesConfigModelSelection: isNodeBundle,
      modelSelection: null,
      desktopModel: "",
      accountAuth: null,
      cleanup: () => {},
    };
  }

  let targetPersonalPath = existsSync(personalPath) ? personalPath : "";
  let tempOverlayPath = "";
  let modelSelection = null;
  let desktopModel = "";
  let accountAuth = null;

  const built = buildZCodeOverlayConfig({
    rawModel: model,
    sessionModel,
    preferredEffort,
    home: effectiveHome,
    personalDoc,
    builtinDoc,
    builtinPath,
    preferNativeAccountAuth,
  });
  if (built) {
    modelSelection = built.modelSelection || null;
    desktopModel = built.desktopModel || "";
    accountAuth = built.accountAuth || null;
    const docToWrite =
      built.overlayDoc ||
      (!targetPersonalPath && built.nativeAccountAuth
        ? { schemaVersion: 1, config: { providerOrder: [], providerConfigRules: { providerRules: [] }, modelConfigRules: {} } }
        : null);
    if (docToWrite) {
      try {
        const runtimeDir = path.join(effectiveHome, ".local-mcp", "runtime");
        mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
        const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        tempOverlayPath = path.join(runtimeDir, `zcode-provider-config-${suffix}.json`);
        writeFileSync(tempOverlayPath, JSON.stringify(docToWrite, null, 2), { encoding: "utf8", mode: 0o600 });
        targetPersonalPath = tempOverlayPath;
      } catch {
        tempOverlayPath = "";
      }
    }
  }

  const cleanup = () => {
    if (!tempOverlayPath) return;
    const p = tempOverlayPath;
    tempOverlayPath = "";
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {}
  };

  if (builtinPath && targetPersonalPath && existsSync(targetPersonalPath)) {
    return {
      env: {
        ...srcEnv,
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinPath,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: targetPersonalPath,
      },
      hasCustomEnv: true,
      usesConfigModelSelection: true,
      modelSelection,
      desktopModel,
      accountAuth,
      cleanup,
    };
  }
  cleanup();
  return {
    env: undefined,
    hasCustomEnv: false,
    usesConfigModelSelection: isNodeBundle,
    modelSelection,
    desktopModel,
    accountAuth: null,
    cleanup: () => {},
  };
}

/**
 * Look up a ZCode session's authoritative workspacePath, workspaceKey, title, model, and mode
 * from ~/.zcode/cli/db/db.sqlite and ~/.zcode/v2/tasks-index.sqlite (read-only).
 * Unlike project-picker scans, this preserves draft workspaces (`~/.zcode/workspace/draft-*`).
 */
export function lookupZCodeSessionMeta(homeDir = os.homedir(), sessionId = "") {
  const sid = String(sessionId || "").trim();
  if (!sid || !homeDir) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let dbRow = null;
  let msgModel = "";
  const cliDbPath = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
  if (existsSync(cliDbPath)) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(cliDbPath, { readOnly: true });
      dbRow =
        db
          .prepare("SELECT id, directory, path, title, time_created, time_updated, last_outcome FROM session WHERE id = ?")
          .get(sid) || null;
      const msgRows = db
        .prepare("SELECT data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 10")
        .all(sid);
      for (const mr of msgRows) {
        try {
          const m = JSON.parse(mr.data || "{}");
          if (
            m?.metadata?.visibility === "model-only" ||
            m?.semantics?.kind === "timeline_event" ||
            m?.semantics?.kind === "system_reminder"
          ) {
            continue;
          }
          const pid = String(
            m?.providerId ||
              m?.providerID ||
              m?.modelSelection?.providerId ||
              m?.model?.providerId ||
              m?.model?.providerID ||
              ""
          ).trim();
          const mid = String(
            m?.modelId ||
              m?.modelID ||
              m?.modelSelection?.modelId ||
              m?.model?.modelId ||
              m?.model?.modelID ||
              ""
          ).trim();
          if (pid && mid) {
            msgModel = `${pid}/${mid}`;
            break;
          }
          if (mid && !msgModel) {
            msgModel = mid;
          }
        } catch {}
      }
    } catch {
      // Optional CLI db.
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  let idxRow = null;
  const tasksDbPath = path.join(homeDir, ".zcode", "v2", "tasks-index.sqlite");
  if (existsSync(tasksDbPath)) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(tasksDbPath, { readOnly: true });
      idxRow =
        db
          .prepare(
            "SELECT workspace_key, workspace_path, root_path, title, model, mode, task_status, project_id, meta_json FROM tasks WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1"
          )
          .get(sid) || null;
    } catch {
      // Optional tasks-index db.
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  if (!dbRow && !idxRow) return null;
  let thoughtLevel = "";
  if (idxRow?.meta_json) {
    try {
      const parsedMeta = JSON.parse(idxRow.meta_json);
      if (typeof parsedMeta?.thoughtLevel === "string" && parsedMeta.thoughtLevel.trim()) {
        thoughtLevel = parsedMeta.thoughtLevel.trim();
      }
    } catch {}
  }
  const workspacePath = String(
    dbRow?.path || dbRow?.directory || idxRow?.workspace_path || idxRow?.root_path || ""
  ).trim();
  const workspaceKey = String(idxRow?.workspace_key || workspacePath || "").trim();
  return {
    found: true,
    sessionId: sid,
    cwd: workspacePath,
    workspacePath,
    workspaceKey: workspaceKey || workspacePath,
    title: String(idxRow?.title || dbRow?.title || "").trim(),
    model: String(idxRow?.model || msgModel || "").trim(),
    mode: String(idxRow?.mode || "").trim(),
    thoughtLevel,
    projectId: String(idxRow?.project_id || "").trim(),
  };
}

function summarizeTaskTitle(title, prompt) {
  const cleanTitle = String(title || "").trim();
  if (cleanTitle && !/^zcode task$/i.test(cleanTitle) && !/^task tsk_/i.test(cleanTitle) && !/^follow-up task$/i.test(cleanTitle)) {
    return cleanTitle.slice(0, 120);
  }
  const stripped = String(prompt || "")
    .replace(/^\[(?:Task|from:)[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return (stripped || cleanTitle || "ZCode session").slice(0, 80);
}

/**
 * Synchronize a ZCode session's state into ~/.zcode/v2/tasks-index.sqlite (when present)
 * so ZCode Desktop's sidebar immediately reflects newly created or updated sessions.
 */
export function syncZCodeTasksIndex({
  homeDir = os.homedir(),
  sessionId = "",
  workspacePath = "",
  workspaceKey = "",
  title = "",
  prompt = "",
  response = "",
  status = "completed",
  model = "",
  mode = "",
} = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid || !homeDir) return { ok: false, skipped: true };
  const tasksDbPath = path.join(homeDir, ".zcode", "v2", "tasks-index.sqlite");
  if (!existsSync(tasksDbPath)) return { ok: false, skipped: true };
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return { ok: false, skipped: true };

  let db = null;
  try {
    db = new sqlite.DatabaseSync(tasksDbPath);
    db.exec("PRAGMA busy_timeout = 3000;");
    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get();
    if (!tableExists) return { ok: false, skipped: true };

    const now = Date.now();
    const taskStatus = status === "failed" || status === "error" ? "error" : status === "running" ? "running" : "completed";
    const cliOutcome = taskStatus === "error" ? "failed" : taskStatus;
    const cleanPrompt = String(prompt || "").replace(/^\[(?:Task|from:)[^\]]*\]\s*/i, "").trim();
    const cleanResponse = sanitizeSensitiveText(String(response || "")).trim();
    const cleanSnippet = [cleanPrompt, cleanResponse].filter(Boolean).join("\n").slice(0, 4000);

    const existing = db
      .prepare("SELECT workspace_key, workspace_path, title, mode, model, created_at, meta_json, searchable_text FROM tasks WHERE task_id = ? LIMIT 1")
      .get(sid);

    if (existing) {
      let meta = {};
      try {
        meta = JSON.parse(existing.meta_json || "{}");
      } catch {}
      meta.taskId = sid;
      meta.updatedAt = now;
      meta.status = taskStatus;
      if (!meta.workspacePath && existing.workspace_path) meta.workspacePath = existing.workspace_path;
      const mergedSearch = [String(existing.searchable_text || "").trim(), cleanSnippet]
        .filter(Boolean)
        .join("\n")
        .slice(-4000);
      db.prepare(
        `UPDATE tasks
         SET task_status = ?,
             updated_at = ?,
             cli_updated_at = ?,
             cli_last_outcome = ?,
             meta_json = ?,
             searchable_text = ?,
             deleted = 0,
             cli_deleted = 0
         WHERE workspace_key = ? AND task_id = ?`
      ).run(
        taskStatus,
        now,
        now,
        cliOutcome,
        JSON.stringify(meta),
        mergedSearch,
        existing.workspace_key,
        sid
      );
      return { ok: true, action: "updated" };
    }

    const effectiveWsPath = String(workspacePath || workspaceKey || homeDir).trim();
    const effectiveWsKey = String(workspaceKey || effectiveWsPath).trim();
    const effectiveTitle = summarizeTaskTitle(title, prompt);
    const effectiveMode = String(mode || "build").trim() || "build";

    let projectId = null;
    try {
      const wsCandidates = [effectiveWsPath];
      if (existsSync(effectiveWsPath)) {
        const realWs = realpathSync(effectiveWsPath);
        if (realWs && !wsCandidates.includes(realWs)) wsCandidates.push(realWs);
        const nativeWs = realpathSync.native?.(effectiveWsPath);
        if (nativeWs && !wsCandidates.includes(nativeWs)) wsCandidates.push(nativeWs);
      }
      const projStmt = db.prepare("SELECT project_id FROM project_roots WHERE root_path = ? LIMIT 1");
      for (const candidate of wsCandidates) {
        const projRow = projStmt.get(candidate);
        if (projRow?.project_id) {
          projectId = String(projRow.project_id);
          break;
        }
      }
      if (!projectId && PLATFORM === "win32") {
        const normSet = new Set(wsCandidates.map((c) => c.toLowerCase()));
        const rows = db.prepare("SELECT project_id, root_path FROM project_roots").all();
        for (const r of rows) {
          const rp = String(r?.root_path || "").trim();
          if (!rp) continue;
          const nativeRp = existsSync(rp) ? realpathSync.native?.(rp) || rp : rp;
          if (normSet.has(rp.toLowerCase()) || normSet.has(nativeRp.toLowerCase())) {
            projectId = String(r.project_id);
            break;
          }
        }
      }
    } catch {}

    const meta = {
      taskId: sid,
      title: effectiveTitle,
      workspacePath: effectiveWsPath,
      createdAt: now,
      updatedAt: now,
      mode: effectiveMode,
      provider: "glm",
      titleOverridden: false,
      status: taskStatus,
      ...(model ? { model } : {}),
      target: null,
    };

    const colsInfo = db.prepare("PRAGMA table_info(tasks)").all();
    const colSet = new Set(colsInfo.map((c) => String(c.name || "")));
    const fields = [
      ["workspace_key", effectiveWsKey],
      ["workspace_path", effectiveWsPath],
      ["task_id", sid],
      ["title", effectiveTitle],
      ["task_status", taskStatus],
      ["provider", "glm"],
      ["mode", effectiveMode],
      ["model", model || null],
      ["created_at", now],
      ["updated_at", now],
      ["last_unread_at", now],
      ["pinned", 0],
      ["archived", 0],
      ["deleted", 0],
      ["title_overridden", 0],
      ["meta_json", JSON.stringify(meta)],
      ["searchable_text", cleanSnippet],
      ["host_id", "local"],
      ["root_path", effectiveWsPath],
      ["project_id", projectId],
      ["cli_title", effectiveTitle],
      ["handoff_pending", 0],
      ["cli_title_source", "first_input"],
      ["cli_created_at", now],
      ["cli_updated_at", now],
      ["cli_last_outcome", cliOutcome],
      ["cli_deleted", 0],
    ].filter(([col]) => colSet.has(col));

    const placeholders = fields.map(() => "?").join(", ");
    const colNames = fields.map(([col]) => col).join(", ");
    db.prepare(`INSERT OR IGNORE INTO tasks (${colNames}) VALUES (${placeholders})`).run(
      ...fields.map(([, val]) => val)
    );
    return { ok: true, action: "inserted" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function extractAssistantTextFromMessages(messages, ignoreMessageIds = new Set()) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    const info = msg?.info || {};
    if (info.role !== "assistant") continue;
    const msgId = String(info.id || info.messageId || "");
    if (msgId && ignoreMessageIds.has(msgId)) continue;
    const parts = Array.isArray(msg?.parts) ? msg.parts : [];
    const texts = parts
      .filter((p) => p && p.type === "text" && !p.synthetic && typeof p.text === "string" && p.text.trim())
      .map((p) => p.text);
    if (texts.length > 0) {
      return texts.join("\n").trim();
    }
  }
  return "";
}

function buildServerRequestResponse(msg, accountAuth = null) {
  const method = String(msg?.method || "");
  if (method === "session/requestRuntimePreferences") {
    return { id: msg.id, result: { nativeSearchEnhancementsEnabled: false } };
  }
  if (method === "interaction/requestProviderRuntimeHeaders") {
    if (accountAuth?.apiKey) {
      return {
        id: msg.id,
        result: {
          headersApplied: true,
          requestAuth: { apiKey: accountAuth.apiKey },
        },
      };
    }
    return {
      id: msg.id,
      result: {
        headersApplied: false,
        errorMessage: "No runtime API key configured for ZCode account provider",
      },
    };
  }
  if (method === "subagents/readRuntimeConfig") {
    return { id: msg.id, result: { kind: "built-in-fallback" } };
  }
  if (method === "interaction/requestPermission") {
    return { id: msg.id, result: { decision: "allow" } };
  }
  if (method === "interaction/requestUserInput") {
    return { id: msg.id, result: { action: "decline", reason: "Non-interactive LocalMCP dispatch" } };
  }
  if (method === "interaction/requestOfficialMcpAuthHeaders") {
    return { id: msg.id, result: { ok: false, reason: "official_auth_unavailable" } };
  }
  if (method === "interaction/browserList") {
    return { id: msg.id, result: { browsers: [] } };
  }
  return {
    id: msg.id,
    error: { code: -32601, message: `Unsupported client method: ${method}` },
  };
}

function sameModelSelection(a, b) {
  if (!a || !b) return false;
  return (
    String(a.providerId || "") === String(b.providerId || "") &&
    String(a.modelId || "") === String(b.modelId || "") &&
    String(a.options?.reasoningLevel || "") === String(b.options?.reasoningLevel || "")
  );
}

/**
 * Execute a single ZCode create-or-resume turn over `zcode.cjs app-server --stdio` (NDJSON RPC).
 * Returns the spawned child immediately while driving the protocol session asynchronously and
 * streaming/persisting results into the LocalMCP task store + ZCode tasks-index.sqlite.
 */
export function runZCodeAppServerTurn({
  bin,
  env,
  cwd = "",
  workspaceKey = "",
  workspacePath = "",
  sessionId = "",
  createSessionId = "",
  prompt = "",
  modelSelection = null,
  desktopModel = "",
  accountAuth = null,
  title = "",
  mode = "",
  surface = "desktop",
  taskId = "",
  store = null,
  homeDir = os.homedir(),
  timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  onOverlayCleanup = null,
} = {}) {
  const effectiveWsPath = String(workspacePath || cwd || process.cwd()).trim();
  const effectiveWsKey = String(workspaceKey || effectiveWsPath).trim();
  const args = ["app-server", "--stdio"];
  if (surface) args.push("--surface", surface);

  const spawnCwd = existsSync(effectiveWsPath) ? effectiveWsPath : process.cwd();
  const resolved = resolveCliInvocation(bin, args, childEnvironment(env));
  const child = spawn(resolved.bin, resolved.args, {
    cwd: spawnCwd,
    shell: false,
    detached: PLATFORM !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: resolved.env,
  });

  const diskLogger =
    taskId && store
      ? createTaskDiskLogger({
          taskId,
          bin: resolved.bin,
          args: resolved.args,
          cwd: spawnCwd,
          store,
          homeDir,
          transport: "zcode_app_server",
        })
      : null;
  if (diskLogger) {
    diskLogger.logStart({ pid: child.pid || null });
  }

  const isResume = Boolean(String(sessionId || "").trim());
  const initialSessionId = isResume ? String(sessionId).trim() : String(createSessionId || generateZCodeSessionId()).trim();
  if (taskId && store) {
    store.updateTask(taskId, {
      pid: child.pid || null,
      status: "working",
      ...(initialSessionId ? { sessionId: initialSessionId } : {}),
      ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
    });
  }

  let nextRpcId = 1;
  const pending = new Map();
  let stdoutBuf = "";
  let stderrTail = "";
  let activeSessionId = isResume ? initialSessionId : "";
  let streamedText = "";
  let flushedOutput = "";
  const textPartMap = new Map();
  let settled = false;
  let turnDoneResolve = null;
  let stateDoneResolve = null;
  let turnOutcome = null;
  let stateOutcome = null;
  let overallTimer = null;

  const turnDonePromise = new Promise((resolve) => {
    turnDoneResolve = resolve;
  });
  const stateDonePromise = new Promise((resolve) => {
    stateDoneResolve = resolve;
  });

  const flushLiveText = (candidateText, { trimEnd = false } = {}) => {
    if (!taskId || !store) return;
    const rawMsg = sanitizeSensitiveText(String(candidateText || "")).trimStart();
    const nextMsg = trimEnd ? rawMsg.trimEnd() : rawMsg;
    if (!nextMsg || nextMsg === flushedOutput) return;
    if (nextMsg.startsWith(flushedOutput)) {
      const delta = nextMsg.slice(flushedOutput.length);
      if (delta) store.appendTaskOutput(taskId, delta);
    } else {
      const sep = flushedOutput ? "\n\n" : "";
      store.appendTaskOutput(taskId, `${sep}${nextMsg}`);
    }
    flushedOutput = nextMsg;
  };

  const sendWire = (obj) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const rpc = (method, params, rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ZCode app-server RPC '${method}' timed out after ${rpcTimeoutMs}ms`));
      }, rpcTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, method });
      if (!sendWire({ id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`ZCode app-server stdin closed before sending '${method}'`));
      }
    });

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== "object") return;

    // 1. Server-to-client RPC request (must answer promptly or server blocks)
    if ("id" in msg && "method" in msg) {
      sendWire(buildServerRequestResponse(msg, accountAuth));
      return;
    }

    // 2. Response to our client RPC request
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const errMsg =
          typeof msg.error?.message === "string"
            ? msg.error.message
            : JSON.stringify(msg.error);
        const err = new Error(errMsg);
        err.code = msg.error?.code;
        err.data = msg.error?.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 3. Server notification
    if ("method" in msg) {
      const params = msg.params && typeof msg.params === "object" ? msg.params : {};
      if (msg.method === "session/event") {
        const evType = String(params.type || "");
        const payload = params.payload && typeof params.payload === "object" ? params.payload : {};
        if (evType === "part.delta") {
          if (typeof payload.delta === "string" && payload.delta && (!payload.field || payload.field === "text")) {
            streamedText += payload.delta;
            flushLiveText(streamedText);
          }
        } else if (evType === "part.upserted" || evType === "part.started") {
          const part = payload.part;
          if (part && part.type === "text" && !part.synthetic && typeof part.text === "string" && part.text) {
            const pid = String(part.id || part.partId || "default");
            textPartMap.set(pid, part.text);
          }
        } else if (evType === "turn.completed") {
          const respText = typeof payload.response === "string" ? payload.response : "";
          turnOutcome = { ok: true, response: respText };
          turnDoneResolve?.(turnOutcome);
        } else if (evType === "turn.failed") {
          const errObj = payload.error;
          const errMsg =
            typeof errObj === "string"
              ? errObj
              : typeof errObj?.message === "string"
              ? errObj.message
              : "ZCode turn failed";
          turnOutcome = { ok: false, error: errMsg };
          turnDoneResolve?.(turnOutcome);
        }
      } else if (msg.method === "state.updated") {
        const reason = String(params.reason || "");
        const sid = String(params.sessionId || "");
        if (params.scope === "session" && (!activeSessionId || !sid || sid === activeSessionId)) {
          if (reason === "prompt_completed") {
            stateOutcome = { ok: true };
            stateDoneResolve?.(stateOutcome);
          } else if (reason === "prompt_failed") {
            const errMsg =
              typeof params.patch?.lastError?.message === "string"
                ? params.patch.lastError.message
                : "ZCode turn failed";
            stateOutcome = { ok: false, error: errMsg };
            stateDoneResolve?.(stateOutcome);
          }
        }
      }
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    diskLogger?.writeChunk("stdout", chunk);
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        handleMessage(JSON.parse(trimmed));
      } catch {}
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    diskLogger?.writeChunk("stderr", chunk);
    stderrTail = `${stderrTail}${chunk}`.slice(-2000);
  });

  const closePromise = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      diskLogger?.logExit({ code, signal });
      if (stdoutBuf.trim()) {
        try {
          handleMessage(JSON.parse(stdoutBuf.trim()));
        } catch {}
        stdoutBuf = "";
      }
      const err = new Error(
        `ZCode app-server exited (code=${code ?? 1})${stderrTail.trim() ? `: ${stderrTail.trim().slice(-240)}` : ""}`
      );
      rejectAllPending(err);
      if (!turnOutcome) {
        turnOutcome = { ok: false, error: err.message };
        turnDoneResolve?.(turnOutcome);
      }
      if (!stateOutcome) {
        stateOutcome = { ok: false, error: err.message };
        stateDoneResolve?.(stateOutcome);
      }
      resolve(code);
    });
  });

  child.once("error", (err) => {
    diskLogger?.logEvent("error", err.message);
    rejectAllPending(err);
    if (!turnOutcome) {
      turnOutcome = { ok: false, error: err.message };
      turnDoneResolve?.(turnOutcome);
    }
    if (!stateOutcome) {
      stateOutcome = { ok: false, error: err.message };
      stateDoneResolve?.(stateOutcome);
    }
  });

  const cleanupProcess = async () => {
    if (overallTimer) {
      clearTimeout(overallTimer);
      overallTimer = null;
    }
    try {
      if (activeSessionId && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        await rpc("session/close", { sessionId: activeSessionId }, 3000).catch(() => {});
      }
    } catch {}
    try {
      child.stdin?.end();
    } catch {}
    await Promise.race([closePromise, new Promise((r) => setTimeout(r, 2500))]);
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {}
      if (child.pid) {
        await killProcessTree(child.pid).catch(() => {});
      }
    }
    try {
      onOverlayCleanup?.();
    } catch {}
  };

  const finalizeTask = ({ ok, response = "", error = "" }) => {
    if (settled) return;
    settled = true;
    const cleanResponse = sanitizeSensitiveText(response).trim();
    const cleanError = sanitizeSensitiveText(error).trim();

    if (activeSessionId) {
      syncZCodeTasksIndex({
        homeDir,
        sessionId: activeSessionId,
        workspacePath: effectiveWsPath,
        workspaceKey: effectiveWsKey,
        title,
        prompt,
        response: cleanResponse,
        status: ok ? "completed" : "failed",
        model: desktopModel,
        mode,
      });
    }

    if (!taskId || !store) return;
    const latest = store.getTask(taskId);
    if (!latest || latest.status === "cancelled") return;

    if (ok) {
      flushLiveText(cleanResponse, { trimEnd: true });
      const summaryTruncated = cleanResponse.length > 2000;
      const summary = summaryTruncated ? `... (truncated) ${cleanResponse.slice(-1980)}` : cleanResponse;
      store.updateTask(taskId, {
        status: "completed",
        statusMessage: "ZCode app-server completed",
        sessionId: activeSessionId || latest.sessionId,
        pid: null,
        result: {
          summary,
          ...(summaryTruncated ? { summaryTruncated: true } : {}),
          exitCode: 0,
          sessionId: activeSessionId || latest.sessionId || undefined,
        },
      });
    } else {
      const msg = cleanError || "ZCode app-server turn failed";
      diskLogger?.logEvent("failed", msg);
      store.updateTask(taskId, {
        status: "failed",
        statusMessage: msg,
        sessionId: activeSessionId || latest.sessionId,
        pid: null,
        error: { code: -32000, message: msg },
      });
    }
  };

  const drive = async () => {
    const workspaceObj = { workspaceKey: effectiveWsKey, workspacePath: effectiveWsPath };
    const preExistingAssistantIds = new Set();

    if (Number(timeoutMs) > 0) {
      overallTimer = setTimeout(() => {
        const msg = `ZCode app-server turn timed out after ${timeoutMs}ms`;
        turnOutcome = { ok: false, error: msg };
        turnDoneResolve?.(turnOutcome);
        stateOutcome = { ok: false, error: msg };
        stateDoneResolve?.(stateOutcome);
      }, Number(timeoutMs));
      overallTimer.unref?.();
    }

    try {
      if (accountAuth?.updateParams) {
        await rpc("provider/updateAccountConfig", accountAuth.updateParams);
      }
      if (activeSessionId) {
        const resumed = await rpc("session/resume", {
          sessionId: activeSessionId,
          workspace: workspaceObj,
        });
        const resumedSid = resumed?.session?.sessionId || resumed?.session?.id;
        if (typeof resumedSid === "string" && resumedSid.trim()) {
          activeSessionId = resumedSid.trim();
        }
        if (Array.isArray(resumed?.messages)) {
          for (const m of resumed.messages) {
            const id = String(m?.info?.id || m?.info?.messageId || "");
            if (id) preExistingAssistantIds.add(id);
          }
        }
        const restoredModel = resumed?.session?.model || resumed?.settings?.model?.current || null;
        if (modelSelection && !sameModelSelection(restoredModel, modelSelection)) {
          await rpc("session/setModel", {
            sessionId: activeSessionId,
            model: modelSelection,
            persistAsWorkspaceLastUsed: false,
          });
        }
      } else {
        const createParams = {
          ...(initialSessionId ? { sessionId: initialSessionId } : {}),
          workspace: workspaceObj,
          titleGenerationEnabled: true,
          ...(modelSelection ? { model: modelSelection } : {}),
          ...(mode ? { mode } : {}),
        };
        const created = await rpc("session/create", createParams);
        const createdSid = created?.session?.sessionId || created?.session?.id || initialSessionId;
        if (typeof createdSid !== "string" || !createdSid.trim()) {
          throw new Error("ZCode app-server session/create did not return a sessionId");
        }
        activeSessionId = createdSid.trim();
        if (taskId && store) {
          store.updateTask(taskId, { sessionId: activeSessionId });
        }
        syncZCodeTasksIndex({
          homeDir,
          sessionId: activeSessionId,
          workspacePath: effectiveWsPath,
          workspaceKey: effectiveWsKey,
          title,
          prompt,
          status: "running",
          model: desktopModel,
          mode,
        });
      }

      await rpc("session/subscribe", {
        sessionId: activeSessionId,
        deliveryKind: "desktop-continuous",
        includeSnapshot: false,
      });

      await rpc("session/send", {
        sessionId: activeSessionId,
        ...(modelSelection ? { modelSelection } : {}),
        content: prompt,
      });

      const firstDone = await Promise.race([turnDonePromise, stateDonePromise]);
      // Wait briefly for state.updated(prompt_completed) so ZCode flushes DB persistence before close
      if (!stateOutcome) {
        await Promise.race([stateDonePromise, new Promise((r) => setTimeout(r, 1500))]);
      }

      const effectiveOk =
        turnOutcome ? turnOutcome.ok : stateOutcome ? stateOutcome.ok : Boolean(firstDone?.ok);
      if (!effectiveOk) {
        const errMsg = turnOutcome?.error || stateOutcome?.error || firstDone?.error || "ZCode turn failed";
        throw new Error(errMsg);
      }

      let finalText =
        (typeof turnOutcome?.response === "string" && turnOutcome.response.trim()) ||
        streamedText.trim() ||
        Array.from(textPartMap.values()).join("\n").trim();

      if (!finalText) {
        try {
          const msgRes = await rpc("session/messages", { sessionId: activeSessionId, limit: 12 }, 10_000);
          finalText = extractAssistantTextFromMessages(msgRes?.messages, preExistingAssistantIds);
        } catch {}
      }

      finalizeTask({ ok: true, response: finalText });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finalizeTask({ ok: false, error: msg });
    } finally {
      await cleanupProcess();
    }
  };

  void drive();
  return child;
}
