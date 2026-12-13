import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { discoverOpenCodeLocations, resolveUserPath } from "./embedded-runtimes.js";
import { isPidAlive } from "./process-utils.js";
import { findExecutable } from "./providers/bin-resolve.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

const KNOWN_EFFORTS = new Set(["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const AGY_VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const CLAUDE_VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"];
const PI_DEFAULT_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh"];
const ANTIGRAVITY_SHORT_ALIASES = new Set(["pro", "flash", "flash_lite"]);

const ENGINE_ENV_PREFIX_ALIASES = Object.freeze({
  workbuddy: ["WORKBUDDY", "CODEBUDDY"],
  "factory-droid": ["FACTORY_DROID", "FACTORY"],
  "qwen-code": ["QWEN_CODE", "QWEN"],
});

function normalizeEngineKeyForLookup(engine) {
  return String(engine || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
}

function getEngineEnvPrefixes(engine) {
  const norm = normalizeEngineKeyForLookup(engine);
  if (!norm) return [];
  const primary = norm.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const aliases = ENGINE_ENV_PREFIX_ALIASES[norm] || [];
  return Array.from(new Set([primary, ...aliases].filter(Boolean)));
}

export function parseDefaultAgentModelsEnv(raw) {
  const models = {};
  const efforts = {};
  const text = String(raw || "").trim();
  if (!text) return { models, efforts };
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const eng = normalizeEngineKeyForLookup(k);
          if (!eng) continue;
          if (typeof v === "string") {
            const clean = v.trim();
            if (clean) models[eng] = clean;
          } else if (v && typeof v === "object") {
            const m = String(v.model || v.defaultModel || "").trim();
            const e = normalizeEffortToken(v.effort || v.defaultEffort || v.reasoningEffort || "");
            if (m) models[eng] = m;
            if (e) efforts[eng] = e;
          }
        }
        return { models, efforts };
      }
    } catch {
      // Fall through to key=value parser.
    }
  }
  for (const part of text.split(/[,;\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const eng = normalizeEngineKeyForLookup(trimmed.slice(0, eqIdx));
    const val = trimmed.slice(eqIdx + 1).trim();
    if (eng && val) models[eng] = val;
  }
  return { models, efforts };
}

export function parseDefaultAgentEffortsEnv(raw) {
  const efforts = {};
  const text = String(raw || "").trim();
  if (!text) return efforts;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const eng = normalizeEngineKeyForLookup(k);
          const eff = normalizeEffortToken(v);
          if (eng && eff) efforts[eng] = eff;
        }
        return efforts;
      }
    } catch {
      // Fall through to key=value parser.
    }
  }
  for (const part of text.split(/[,;\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const eng = normalizeEngineKeyForLookup(trimmed.slice(0, eqIdx));
    const eff = normalizeEffortToken(trimmed.slice(eqIdx + 1));
    if (eng && eff) efforts[eng] = eff;
  }
  return efforts;
}

export function resolveEngineDefaultModelOverride(engine, env = process.env) {
  const envObj = env && typeof env === "object" ? env : {};
  const norm = normalizeEngineKeyForLookup(engine);
  if (!norm) return "";
  for (const prefix of getEngineEnvPrefixes(norm)) {
    const direct = String(envObj[`${prefix}_DEFAULT_MODEL`] || envObj[`LOCALMCP_${prefix}_DEFAULT_MODEL`] || "").trim();
    if (direct) return direct;
  }
  const mapRaw = envObj.DEFAULT_AGENT_MODELS || envObj.LOCALMCP_DEFAULT_AGENT_MODELS || "";
  if (mapRaw) {
    const { models } = parseDefaultAgentModelsEnv(mapRaw);
    if (models[norm]) return models[norm];
    const alt = norm.replace(/-/g, "");
    for (const [k, v] of Object.entries(models)) {
      if (k.replace(/-/g, "") === alt && v) return v;
    }
  }
  return "";
}

export function resolveEngineDefaultEffortOverride(engine, env = process.env) {
  const envObj = env && typeof env === "object" ? env : {};
  const norm = normalizeEngineKeyForLookup(engine);
  if (!norm) return "";
  for (const prefix of getEngineEnvPrefixes(norm)) {
    const direct = normalizeEffortToken(
      envObj[`${prefix}_DEFAULT_EFFORT`] || envObj[`LOCALMCP_${prefix}_DEFAULT_EFFORT`] || ""
    );
    if (direct) return direct;
  }
  const effRaw = envObj.DEFAULT_AGENT_EFFORTS || envObj.LOCALMCP_DEFAULT_AGENT_EFFORTS || "";
  if (effRaw) {
    const map = parseDefaultAgentEffortsEnv(effRaw);
    if (map[norm]) return map[norm];
  }
  const mapRaw = envObj.DEFAULT_AGENT_MODELS || envObj.LOCALMCP_DEFAULT_AGENT_MODELS || "";
  if (mapRaw) {
    const { efforts } = parseDefaultAgentModelsEnv(mapRaw);
    if (efforts[norm]) return efforts[norm];
  }
  return "";
}

function readTextSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function readJsonSafe(filePath) {
  const txt = readTextSafe(filePath);
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export function normalizeEffortToken(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean || clean === "auto" || clean === "default") return "";
  if (clean === "off" || clean === "none") return clean;
  return KNOWN_EFFORTS.has(clean) ? clean : clean;
}

export function mapEffortForAgy(raw) {
  const norm = normalizeEffortToken(raw);
  if (!norm) return "";
  if (norm === "off") return "none";
  if (norm === "ultra") return "max";
  if (norm === "minimal") return "low";
  return AGY_VALID_EFFORTS.has(norm) ? norm : "";
}

function addUniqueModel(list, seen, entry) {
  const id = String(entry?.id || "").trim();
  if (!id || seen.has(id)) return;
  seen.add(id);
  list.push({
    id,
    label: String(entry?.label || id).trim() || id,
    ...(Array.isArray(entry?.efforts) ? { efforts: [...entry.efforts] } : {}),
    ...(entry?.defaultEffort ? { defaultEffort: String(entry.defaultEffort) } : {}),
  });
}

function parseTomlStringValue(rawText, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\r\\n]+)"`, "m");
  const m = rawText.match(re);
  return m ? m[1].trim() : "";
}

function parseTomlStringArray(rawText, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]+)\\]`, "m");
  const m = rawText.match(re);
  if (!m) return [];
  const items = [];
  for (const part of m[1].split(",")) {
    const val = part.trim().replace(/^["']|["']$/g, "");
    if (val) items.push(val);
  }
  return items;
}

function resolveCodexDir(homeDir, env = process.env) {
  const custom = String(env?.CODEX_HOME || "").trim();
  return custom ? resolveUserPath(custom, homeDir) : path.join(homeDir, ".codex");
}

function discoverCodexCatalog(homeDir, env = process.env) {
  const codexDir = resolveCodexDir(homeDir, env);
  const cfgText = readTextSafe(path.join(codexDir, "config.toml"));
  const defaultModel = parseTomlStringValue(cfgText, "model");
  const defaultEffort = normalizeEffortToken(parseTomlStringValue(cfgText, "model_reasoning_effort"));
  const enabledEfforts = parseTomlStringArray(cfgText, "enabled-reasoning-efforts")
    .map((e) => normalizeEffortToken(e))
    .filter((e) => e && e !== "persistent");

  const models = [];
  const seen = new Set();
  const cacheJson = readJsonSafe(path.join(codexDir, "models_cache.json"));
  const rawModels = Array.isArray(cacheJson?.models) ? cacheJson.models : [];

  for (const m of rawModels) {
    if (!m?.slug) continue;
    const slug = String(m.slug).trim();
    const isVisible = m.visibility === "list" || (defaultModel && slug === defaultModel);
    if (!isVisible) continue;
    const supported = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((r) => normalizeEffortToken(typeof r === "string" ? r : r?.effort))
          .filter(Boolean)
      : [];
    addUniqueModel(models, seen, {
      id: slug,
      label: m.display_name || slug,
      efforts: supported.length > 0 ? supported : enabledEfforts.length > 0 ? enabledEfforts : CODEX_DEFAULT_EFFORTS,
      defaultEffort: normalizeEffortToken(m.default_reasoning_level) || defaultEffort,
    });
  }

  if (defaultModel && !seen.has(defaultModel)) {
    addUniqueModel(models, seen, {
      id: defaultModel,
      label: defaultModel,
      efforts: enabledEfforts.length > 0 ? enabledEfforts : CODEX_DEFAULT_EFFORTS,
      defaultEffort,
    });
  }

  const unionEfforts = [];
  const effSeen = new Set();
  for (const eff of [...enabledEfforts, ...models.flatMap((m) => m.efforts || [])]) {
    if (eff && !effSeen.has(eff)) {
      effSeen.add(eff);
      unionEfforts.push(eff);
    }
  }

  const finalEfforts = unionEfforts.length > 0 ? unionEfforts : CODEX_DEFAULT_EFFORTS;
  return {
    engine: "codex",
    defaultModel,
    defaultEffort,
    models,
    efforts: finalEfforts,
    supportsEffort: true,
    effortType: "effort",
  };
}

function resolveClaudeDir(homeDir, env = process.env) {
  const custom = String(env?.CLAUDE_CONFIG_DIR || "").trim();
  return custom ? resolveUserPath(custom, homeDir) : path.join(homeDir, ".claude");
}

function discoverClaudeCatalog(homeDir, probe, env = process.env) {
  const claudeDir = resolveClaudeDir(homeDir, env);
  const baseSettings = readJsonSafe(path.join(claudeDir, "settings.json")) || {};
  const localSettings = readJsonSafe(path.join(claudeDir, "settings.local.json")) || {};
  const settings = {
    ...baseSettings,
    ...localSettings,
    env: {
      ...(baseSettings.env && typeof baseSettings.env === "object" ? baseSettings.env : {}),
      ...(localSettings.env && typeof localSettings.env === "object" ? localSettings.env : {}),
    },
  };
  const envMap = settings.env && typeof settings.env === "object" ? settings.env : {};
  const defaultEffort = normalizeEffortToken(
    settings.effortLevel || envMap.CLAUDE_CODE_EFFORT_LEVEL || env?.CLAUDE_CODE_EFFORT_LEVEL || ""
  );
  const defaultModel = String(
    settings.model ||
      envMap.ANTHROPIC_MODEL ||
      env?.ANTHROPIC_MODEL ||
      envMap.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME ||
      envMap.ANTHROPIC_DEFAULT_OPUS_MODEL ||
      ""
  ).trim();

  const models = [];
  const seen = new Set();
  if (defaultModel) {
    addUniqueModel(models, seen, {
      id: defaultModel,
      label: defaultModel,
      efforts: CLAUDE_VALID_EFFORTS,
      defaultEffort,
    });
  }
  for (const key of [
    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ]) {
    const val = String(envMap[key] || "").trim();
    if (val) {
      addUniqueModel(models, seen, {
        id: val,
        label: val,
        efforts: CLAUDE_VALID_EFFORTS,
        defaultEffort,
      });
    }
  }

  if (probe?.cliInstalled || probe?.installed || existsSync(path.join(homeDir, ".claude"))) {
    for (const [id, label] of [
      ["opus", "Claude Opus (alias)"],
      ["sonnet", "Claude Sonnet (alias)"],
      ["haiku", "Claude Haiku (alias)"],
    ]) {
      addUniqueModel(models, seen, {
        id,
        label,
        efforts: CLAUDE_VALID_EFFORTS,
        defaultEffort,
      });
    }
  }

  return {
    engine: "claude",
    defaultModel,
    defaultEffort,
    models,
    efforts: probe?.cliInstalled || probe?.installed ? CLAUDE_VALID_EFFORTS : [],
    supportsEffort: Boolean(probe?.cliInstalled || probe?.installed),
    effortType: "effort",
  };
}

const agyModelsCache = new Map();
const agyHubConfigsCache = new Map();

export const ANTIGRAVITY_PLACEHOLDER_MODEL_MAP = Object.freeze({
  MODEL_PLACEHOLDER_M532: { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", effort: "high" },
  MODEL_PLACEHOLDER_M535: { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", effort: "xhigh" },
  MODEL_PLACEHOLDER_M533: { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", effort: "medium" },
  MODEL_PLACEHOLDER_M534: { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", effort: "low" },
  MODEL_PLACEHOLDER_M427: { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", effort: "high" },
  MODEL_PLACEHOLDER_M437: { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", effort: "medium" },
  MODEL_PLACEHOLDER_M438: { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", effort: "low" },
  MODEL_PLACEHOLDER_M525: { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", effort: "high" },
  MODEL_PLACEHOLDER_M528: { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", effort: "xhigh" },
  MODEL_PLACEHOLDER_M526: { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", effort: "medium" },
  MODEL_PLACEHOLDER_M527: { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", effort: "low" },
  MODEL_PLACEHOLDER_M537: { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", effort: "" },
  MODEL_PLACEHOLDER_M667: { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", effort: "" },
  MODEL_PLACEHOLDER_M681: { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", effort: "" },
  MODEL_PLACEHOLDER_M400: { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", effort: "low" },
  MODEL_PLACEHOLDER_M401: { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", effort: "medium" },
  MODEL_PLACEHOLDER_M402: { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", effort: "high" },
  MODEL_PLACEHOLDER_M403: { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)", effort: "low" },
  MODEL_PLACEHOLDER_M404: { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)", effort: "medium" },
  MODEL_PLACEHOLDER_M405: { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)", effort: "high" },
});

export const ANTIGRAVITY_SLUG_TO_PLACEHOLDER_MAP = Object.freeze(
  Object.fromEntries(
    Object.entries(ANTIGRAVITY_PLACEHOLDER_MODEL_MAP).map(([enumId, entry]) => [
      String(entry.id || "").trim().toLowerCase(),
      enumId,
    ])
  )
);

const ANTIGRAVITY_LABEL_TO_PLACEHOLDER_MAP = Object.freeze(
  Object.fromEntries(
    Object.entries(ANTIGRAVITY_PLACEHOLDER_MODEL_MAP).map(([enumId, entry]) => [
      String(entry.label || "").trim().toLowerCase(),
      enumId,
    ])
  )
);

const ANTIGRAVITY_TIER_ORDER_ASC = ["none", "low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"];

const TIER_RANK_DESC = new Map([
  ["max", 0],
  ["xhigh", 1],
  ["high", 2],
  ["medium", 3],
  ["low", 4],
  ["none", 5],
]);

export function extractTierEffortFromModel(rawModel) {
  const clean = String(rawModel || "").trim();
  if (!clean) return "";
  const mapped = ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[clean.toUpperCase()];
  if (mapped?.effort) return mapped.effort;
  const m = clean.match(/-(max|xhigh|high|medium|low|none)$/i);
  return m ? normalizeEffortToken(m[1]) : "";
}

function splitAntigravityModelFamily(modelId) {
  const clean = String(modelId || "").trim().toLowerCase().replace(/-tiered-/g, "-");
  const m = clean.match(/^(.*?)-(max|xhigh|high|medium|low|none)$/);
  if (!m) return { family: clean, tier: "" };
  return { family: m[1], tier: m[2] };
}

const ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS = (() => {
  const byFamily = new Map();
  for (const entry of Object.values(ANTIGRAVITY_PLACEHOLDER_MODEL_MAP)) {
    const { family, tier } = splitAntigravityModelFamily(entry.id);
    if (!family) continue;
    if (!byFamily.has(family)) byFamily.set(family, new Set());
    if (tier) byFamily.get(family).add(tier);
  }
  const out = new Map();
  for (const [family, tiers] of byFamily.entries()) {
    out.set(
      family,
      ANTIGRAVITY_TIER_ORDER_ASC.filter((t) => tiers.has(t))
    );
  }
  return out;
})();

export function resolveAntigravityModelEfforts(modelId, models = []) {
  const clean = String(modelId || "").trim();
  if (!clean) return null;
  const mapped = ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[clean.toUpperCase()];
  const normalizedId = (mapped?.id || clean).toLowerCase().replace(/-tiered-/g, "-");
  const { family } = splitAntigravityModelFamily(normalizedId);
  if (Array.isArray(models) && models.length > 0) {
    const exact = models.find((m) => String(m?.id || "").toLowerCase().replace(/-tiered-/g, "-") === normalizedId);
    if (exact && Array.isArray(exact.efforts)) return [...exact.efforts];
    const famSibling = models.find(
      (m) => splitAntigravityModelFamily(m?.id).family === family && Array.isArray(m?.efforts)
    );
    if (famSibling) return [...famSibling.efforts];
  }
  if (ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS.has(family)) {
    return [...ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS.get(family)];
  }
  return null;
}

export function mapAntigravityEnumToSlug(enumId, { hubConfigs = null, agyModels = [] } = {}) {
  const clean = String(enumId || "").trim();
  if (!clean) return "";
  const upper = clean.toUpperCase();
  const staticEntry = ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[upper];
  if (staticEntry?.id) return staticEntry.id;
  const hubLabel = hubConfigs?.enumToLabel?.get(clean) || hubConfigs?.enumToLabel?.get(upper) || "";
  if (hubLabel && Array.isArray(agyModels) && agyModels.length > 0) {
    const matched = agyModels.find((m) => String(m?.label || "").trim().toLowerCase() === hubLabel.toLowerCase());
    if (matched?.id) return String(matched.id).trim();
  }
  if (hubLabel) {
    const byLabelEnum = ANTIGRAVITY_LABEL_TO_PLACEHOLDER_MAP[hubLabel.toLowerCase()];
    if (byLabelEnum && ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[byLabelEnum]?.id) {
      return ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[byLabelEnum].id;
    }
  }
  return "";
}

export function mapAntigravitySlugToEnum(modelInput, { hubConfigs = null, agyModels = [] } = {}) {
  const clean = String(modelInput || "").trim();
  if (!clean) return "";
  if (/^MODEL_[A-Z0-9_]+$/i.test(clean)) return clean.toUpperCase();
  const low = clean.toLowerCase();
  if (ANTIGRAVITY_SHORT_ALIASES.has(low)) return "";
  const normalizedSlug = low.replace(/-tiered-/g, "-");
  if (ANTIGRAVITY_SLUG_TO_PLACEHOLDER_MAP[normalizedSlug]) {
    return ANTIGRAVITY_SLUG_TO_PLACEHOLDER_MAP[normalizedSlug];
  }
  if (ANTIGRAVITY_LABEL_TO_PLACEHOLDER_MAP[low]) {
    return ANTIGRAVITY_LABEL_TO_PLACEHOLDER_MAP[low];
  }
  if (hubConfigs?.enumToLabel instanceof Map && hubConfigs.enumToLabel.size > 0) {
    let targetLabel = "";
    if (Array.isArray(agyModels) && agyModels.length > 0) {
      const matched = agyModels.find(
        (m) => String(m?.id || "").trim().toLowerCase().replace(/-tiered-/g, "-") === normalizedSlug
      );
      if (matched?.label) targetLabel = String(matched.label).trim().toLowerCase();
    }
    for (const [enumKey, labelVal] of hubConfigs.enumToLabel.entries()) {
      const cleanLabel = String(labelVal || "").trim().toLowerCase();
      if (!cleanLabel) continue;
      if (cleanLabel === low || (targetLabel && cleanLabel === targetLabel)) {
        return String(enumKey).trim().toUpperCase();
      }
    }
  }
  return "";
}

export function combineAntigravityModelAndEffort(modelInput, effort, { hubConfigs = null, agyModels = [] } = {}) {
  const raw = String(modelInput || "").trim();
  const mappedEffort = mapEffortForAgy(effort);
  if (!raw) return "";
  let slug = raw;
  if (/^MODEL_[A-Z0-9_]+$/i.test(raw)) {
    const resolvedSlug = mapAntigravityEnumToSlug(raw, { hubConfigs, agyModels });
    if (!resolvedSlug) return raw;
    slug = resolvedSlug;
  } else {
    const byLabelEnum = ANTIGRAVITY_LABEL_TO_PLACEHOLDER_MAP[raw.toLowerCase()];
    if (byLabelEnum && ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[byLabelEnum]?.id) {
      slug = ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[byLabelEnum].id;
    } else {
      slug = raw.replace(/-tiered-/gi, "-");
    }
  }
  const lowSlug = slug.toLowerCase();
  if (!mappedEffort || ANTIGRAVITY_SHORT_ALIASES.has(lowSlug)) {
    return slug;
  }
  const { family, tier } = splitAntigravityModelFamily(lowSlug);
  if (!family) return slug;
  const candidate = `${family}-${mappedEffort}`;
  if (ANTIGRAVITY_SLUG_TO_PLACEHOLDER_MAP[candidate]) {
    return candidate;
  }
  if (Array.isArray(agyModels) && agyModels.length > 0) {
    const matched = agyModels.find(
      (m) => String(m?.id || "").trim().toLowerCase().replace(/-tiered-/g, "-") === candidate
    );
    if (matched?.id) return String(matched.id).trim();
  }
  const knownEfforts = ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS.get(family);
  if (knownEfforts) {
    return knownEfforts.includes(mappedEffort) ? candidate : slug;
  }
  if (tier) {
    return candidate;
  }
  return slug;
}

export function readAntigravityPbtxtModelEnum(homeDir = os.homedir()) {
  const pbtxt = readTextSafe(path.join(homeDir || os.homedir(), ".gemini", "antigravity", "antigravity_state.pbtxt"));
  const stateMatch = pbtxt.match(/^\s*last_selected_agent_model\s*:\s*([A-Z0-9_]+)\s*$/m);
  return stateMatch ? stateMatch[1].trim() : "";
}

export function getCachedAgyModelsForHome(homeDir = os.homedir(), agyBin = "") {
  if (agyBin && agyModelsCache.has(agyBin)) {
    return agyModelsCache.get(agyBin)?.models || [];
  }
  const resolvedBin = resolveLocalAgyBin(homeDir, { hasAgyCli: true });
  if (resolvedBin && agyModelsCache.has(resolvedBin)) {
    return agyModelsCache.get(resolvedBin)?.models || [];
  }
  for (const entry of agyModelsCache.values()) {
    if (Array.isArray(entry?.models) && entry.models.length > 0) {
      return entry.models;
    }
  }
  return [];
}

export function resolveAntigravityModelAndEffort({
  model = "",
  effort = "",
  homeDir = os.homedir(),
  env = process.env,
  hubConfigs = null,
  agyModels = null,
  allowDefaultFallback = true,
} = {}) {
  const effectiveHome = homeDir || os.homedir();
  const effectiveHubConfigs = hubConfigs || agyHubConfigsCache.get(String(effectiveHome))?.data || null;
  const effectiveAgyModels = Array.isArray(agyModels) ? agyModels : getCachedAgyModelsForHome(effectiveHome);
  const explicitModel = String(model || "").trim();
  const explicitEffort = mapEffortForAgy(effort);

  let rawModel = explicitModel;
  let source = explicitModel ? "explicit" : "none";
  if (!rawModel && allowDefaultFallback) {
    const envModel = resolveEngineDefaultModelOverride("antigravity", env);
    if (envModel) {
      rawModel = envModel;
      source = "env";
    } else {
      const pbtxtEnum = readAntigravityPbtxtModelEnum(effectiveHome);
      if (pbtxtEnum) {
        rawModel = pbtxtEnum;
        source = "pbtxt";
      } else if (effectiveHubConfigs?.defaultModelEnum) {
        rawModel = String(effectiveHubConfigs.defaultModelEnum).trim();
        source = "hub_catalog";
      }
    }
  }

  const envEffort = !explicitEffort && !explicitModel && allowDefaultFallback
    ? mapEffortForAgy(resolveEngineDefaultEffortOverride("antigravity", env))
    : "";
  const requestedEffort = explicitEffort || envEffort;

  if (!rawModel) {
    return {
      rawModel: "",
      slugModel: "",
      enumModel: "",
      effort: requestedEffort,
      label: "",
      source,
    };
  }

  let slugModel = "";
  let enumModel = "";
  const isEnumInput = /^MODEL_[A-Z0-9_]+$/i.test(rawModel);
  if (isEnumInput) {
    enumModel = rawModel.toUpperCase();
    slugModel = mapAntigravityEnumToSlug(enumModel, { hubConfigs: effectiveHubConfigs, agyModels: effectiveAgyModels });
  } else {
    const combined = combineAntigravityModelAndEffort(rawModel, requestedEffort, {
      hubConfigs: effectiveHubConfigs,
      agyModels: effectiveAgyModels,
    });
    slugModel = combined || rawModel.replace(/-tiered-/gi, "-");
    enumModel = mapAntigravitySlugToEnum(slugModel, { hubConfigs: effectiveHubConfigs, agyModels: effectiveAgyModels });
  }

  if (requestedEffort && slugModel) {
    const adjustedSlug = combineAntigravityModelAndEffort(slugModel, requestedEffort, {
      hubConfigs: effectiveHubConfigs,
      agyModels: effectiveAgyModels,
    });
    if (adjustedSlug && adjustedSlug !== slugModel) {
      slugModel = adjustedSlug;
      enumModel = mapAntigravitySlugToEnum(slugModel, { hubConfigs: effectiveHubConfigs, agyModels: effectiveAgyModels });
    }
  }

  const finalEffort = requestedEffort || extractTierEffortFromModel(slugModel || enumModel);
  const staticEntry = enumModel ? ANTIGRAVITY_PLACEHOLDER_MODEL_MAP[enumModel] : null;
  const label =
    staticEntry?.label ||
    (enumModel ? effectiveHubConfigs?.enumToLabel?.get(enumModel) : "") ||
    effectiveAgyModels.find((m) => String(m?.id || "").toLowerCase() === String(slugModel || "").toLowerCase())?.label ||
    slugModel ||
    enumModel;

  return {
    rawModel,
    slugModel,
    enumModel,
    effort: finalEffort,
    label,
    source,
  };
}

function sortAntigravityModels(models) {
  if (!Array.isArray(models) || models.length === 0) return models || [];
  const familyOrder = new Map();
  const familyTiers = new Map();
  for (const m of models) {
    const { family, tier } = splitAntigravityModelFamily(m.id);
    if (!familyOrder.has(family)) familyOrder.set(family, familyOrder.size);
    if (tier) {
      if (!familyTiers.has(family)) familyTiers.set(family, new Set());
      familyTiers.get(family).add(tier);
    }
  }
  return models
    .map((m, idx) => {
      const { family, tier } = splitAntigravityModelFamily(m.id);
      const tierRank = TIER_RANK_DESC.has(tier) ? TIER_RANK_DESC.get(tier) : 99;
      const tiersSet = familyTiers.get(family);
      const modelEfforts = tiersSet
        ? ANTIGRAVITY_TIER_ORDER_ASC.filter((t) => tiersSet.has(t))
        : ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS.has(family)
        ? [...ANTIGRAVITY_PLACEHOLDER_FAMILY_EFFORTS.get(family)]
        : Array.isArray(m.efforts)
        ? [...m.efforts]
        : [];
      const enriched = { ...m, efforts: modelEfforts };
      return { m: enriched, idx, famRank: familyOrder.get(family), tierRank };
    })
    .sort((a, b) => a.famRank - b.famRank || a.tierRank - b.tierRank || a.idx - b.idx)
    .map((x) => x.m);
}

function findActiveHubForCatalog(homeDir) {
  const daemonDir = path.join(homeDir || os.homedir(), ".gemini", "antigravity", "daemon");
  if (!existsSync(daemonDir)) return null;
  let files = [];
  try {
    files = readdirSync(daemonDir)
      .filter((name) => /^hub_.*\.json$/i.test(name))
      .map((name) => {
        const full = path.join(daemonDir, name);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return null;
  }
  for (const item of files) {
    try {
      const data = JSON.parse(readFileSync(item.full, "utf8"));
      const pid = Number(data?.pid);
      const httpPort = Number(data?.httpPort);
      const csrfToken = String(data?.csrfToken || "");
      if (isPidAlive(pid) && httpPort > 0 && csrfToken) {
        return { pid, httpPort, csrfToken };
      }
    } catch {}
  }
  return null;
}

export async function fetchAgyHubModelConfigsCached(
  homeDir,
  { force = false, timeoutMs = 1500, hub: hubOverride = null, fetchImpl = null } = {}
) {
  const cacheKey = String(homeDir || os.homedir());
  const now = Date.now();
  const cached = agyHubConfigsCache.get(cacheKey);
  if (!force && cached && now - cached.at < 120_000) {
    return cached.data;
  }
  const hub = hubOverride || findActiveHubForCatalog(homeDir);
  const runFetch = typeof fetchImpl === "function" ? fetchImpl : typeof fetch === "function" ? fetch : null;
  if (!hub || !runFetch) {
    return cached?.data || null;
  }
  try {
    const res = await runFetch(
      `http://127.0.0.1:${hub.httpPort}/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`,
      {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-codeium-csrf-token": hub.csrfToken,
          "connect-protocol-version": "1",
        },
        body: "{}",
      }
    );
    if (!res.ok) return cached?.data || null;
    const raw = await res.json().catch(() => null);
    if (!raw || !Array.isArray(raw.clientModelConfigs)) return cached?.data || null;
    const enumToLabel = new Map();
    for (const cfg of raw.clientModelConfigs) {
      const enumId = String(cfg?.modelOrAlias?.model || "").trim();
      const label = String(cfg?.label || "").trim();
      if (enumId && label) enumToLabel.set(enumId, label);
    }
    const defaultModelEnum = String(raw?.defaultOverrideModelConfig?.modelOrAlias?.model || "").trim();
    const data = { enumToLabel, defaultModelEnum };
    agyHubConfigsCache.set(cacheKey, { at: now, data });
    return data;
  } catch {
    return cached?.data || null;
  }
}

function parseAgyModelsText(raw) {
  const models = [];
  const seen = new Set();
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching\b/i.test(trimmed)) continue;
    const parts = trimmed.split("\t");
    if (parts.length >= 2) {
      const id = parts[0].trim();
      const label = parts.slice(1).join(" ").trim();
      if (id && !/\s/.test(id)) {
        addUniqueModel(models, seen, { id, label: label || id });
      }
    }
  }
  return models;
}

async function fetchAgyModelsCached(agyBin, { force = false, timeoutMs = 6000, execFileFn = execFileAsync } = {}) {
  if (!agyBin) return [];
  const now = Date.now();
  const cached = agyModelsCache.get(agyBin);
  if (!force && cached && now - cached.at < 120_000) {
    return cached.models;
  }
  try {
    const { stdout } = await execFileFn(agyBin, ["models"], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    const parsed = parseAgyModelsText(stdout);
    if (parsed.length > 0) {
      agyModelsCache.set(agyBin, { at: now, models: parsed });
      return parsed;
    }
  } catch {}
  return cached?.models || [];
}

function discoverAntigravityCatalog(homeDir, probe, agyCliModels = [], hubConfigs = null, env = process.env) {
  const models = [];
  const seen = new Set();
  for (const m of agyCliModels) {
    addUniqueModel(models, seen, m);
  }
  const sortedModels = sortAntigravityModels(models);

  const resolvedDefault = resolveAntigravityModelAndEffort({
    homeDir,
    env,
    hubConfigs,
    agyModels: sortedModels,
    allowDefaultFallback: true,
  });

  let defaultModel = resolvedDefault.slugModel || resolvedDefault.enumModel || "";
  let defaultEffort = resolvedDefault.effort || "";
  if (defaultModel) {
    const matched = sortedModels.find(
      (m) => String(m.id || "").toLowerCase().replace(/-tiered-/g, "-") === defaultModel.toLowerCase().replace(/-tiered-/g, "-")
    );
    if (matched) {
      defaultModel = matched.id;
      defaultEffort = defaultEffort || extractTierEffortFromModel(matched.id);
    } else if (sortedModels.length === 0) {
      const fallbackEfforts = resolveAntigravityModelEfforts(defaultModel);
      addUniqueModel(sortedModels, seen, {
        id: defaultModel,
        label: resolvedDefault.label || defaultModel,
        ...(Array.isArray(fallbackEfforts) ? { efforts: fallbackEfforts } : {}),
      });
    }
  }

  const agyAvailable = Boolean(
    probe?.hasAgyCli ||
      probe?.acpSupported ||
      probe?.available ||
      probe?.installed ||
      /agy/i.test(probe?.executable || "") ||
      sortedModels.some((m) => Array.isArray(m.efforts) && m.efforts.length > 0) ||
      Boolean(defaultEffort)
  );
  const supportsEffort = Boolean(agyAvailable);
  const unionSet = new Set();
  for (const m of sortedModels) {
    if (Array.isArray(m.efforts)) {
      for (const eff of m.efforts) {
        if (eff) unionSet.add(eff);
      }
    }
  }
  let catalogEfforts = [];
  if (supportsEffort) {
    if (unionSet.size > 0) {
      catalogEfforts = ANTIGRAVITY_TIER_ORDER_ASC.filter((t) => unionSet.has(t));
    } else {
      const hasKnownZeroEffortModel =
        sortedModels.length > 0 && sortedModels.every((m) => Array.isArray(m.efforts) && m.efforts.length === 0);
      if (!hasKnownZeroEffortModel) {
        const fallbackSet = new Set(ANTIGRAVITY_DEFAULT_EFFORTS);
        if (defaultEffort && ANTIGRAVITY_TIER_ORDER_ASC.includes(defaultEffort)) {
          fallbackSet.add(defaultEffort);
        }
        catalogEfforts = ANTIGRAVITY_TIER_ORDER_ASC.filter((t) => fallbackSet.has(t));
      }
    }
  }

  return {
    engine: "antigravity",
    defaultModel,
    defaultEffort,
    models: sortedModels,
    efforts: catalogEfforts,
    supportsEffort,
    effortType: supportsEffort ? "effort" : "none",
    modelsIncomplete: agyCliModels.length === 0,
  };
}

function discoverDshCatalog(homeDir, env = process.env, dshHomeOverride = "") {
  const models = [];
  const seen = new Set();
  let defaultModel = "";
  const dshHome = String(dshHomeOverride || env?.DSH_HOME || path.join(homeDir, ".dsh")).trim();

  for (const prof of ["desktop", "headless"]) {
    const yml = readTextSafe(path.join(dshHome, "profiles", prof, "cordis.patch.yml"));
    if (!yml) continue;
    const defMatch = yml.match(/agent-default-model[\s\S]{0,240}?model:\s*([^\r\n#]+)/);
    if (defMatch && !defaultModel) {
      defaultModel = defMatch[1].trim().replace(/^["']|["']$/g, "");
    }
    const idMatches = yml.matchAll(/^\s*-\s*id:\s*([^\r\n#]+)(?:\r?\n\s*name:\s*([^\r\n#]+))?/gm);
    for (const m of idMatches) {
      const id = m[1].trim().replace(/^["']|["']$/g, "");
      if (!id || id === "llm-pi-ai" || id === "ui-chat" || id === "ui-settings" || id === "agent-default-model") continue;
      if (id.startsWith("ui-") || id === "pet" || id === "web-search-deepseek" || id === "plugin-market") continue;
      const label = m[2] ? m[2].trim().replace(/^["']|["']$/g, "") : id;
      addUniqueModel(models, seen, { id, label });
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    addUniqueModel(models, seen, { id: defaultModel, label: defaultModel });
  }

  return {
    engine: "dsh",
    defaultModel,
    defaultEffort: "",
    models,
    efforts: [],
    supportsEffort: false,
    effortType: "none",
  };
}

function addOpenCodeDbRecentModels(dbPath, models, seen, setDefaultModel) {
  if (!dbPath || !existsSync(dbPath)) return;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const sRows = db
        .prepare(
          `SELECT model
           FROM session
           WHERE model IS NOT NULL AND model != '' AND (time_archived IS NULL OR time_archived = 0)
           ORDER BY COALESCE(time_updated, time_created, 0) DESC
           LIMIT 30`
        )
        .all();
      for (const r of sRows) {
        const raw = String(r.model || "").trim();
        if (!raw) continue;
        let fullId = raw;
        if (raw.startsWith("{")) {
          try {
            const obj = JSON.parse(raw);
            const id = String(obj?.id || obj?.modelID || "").trim();
            const pid = String(obj?.providerID || "").trim();
            fullId = id ? (pid && !id.includes("/") ? `${pid}/${id}` : id) : "";
          } catch {
            fullId = "";
          }
        }
        if (fullId) {
          setDefaultModel(fullId);
          addUniqueModel(models, seen, { id: fullId, label: fullId });
        }
      }
    } catch {}
    try {
      const mRows = db
        .prepare("SELECT data FROM message ORDER BY COALESCE(time_created, 0) DESC LIMIT 40")
        .all();
      for (const r of mRows) {
        let d = null;
        try {
          d = JSON.parse(r.data || "{}");
        } catch {}
        if (!d || typeof d !== "object") continue;
        const pid = String(d.providerID || d.model?.providerID || "").trim();
        const mid = String(d.modelID || d.model?.modelID || d.model?.id || "").trim();
        if (!mid) continue;
        const fullId = pid && !mid.includes("/") ? `${pid}/${mid}` : mid;
        setDefaultModel(fullId);
        addUniqueModel(models, seen, { id: fullId, label: fullId });
      }
    } catch {}
  } catch {
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function discoverOpenCodeCatalog(homeDir, env = process.env) {
  const models = [];
  const seen = new Set();
  let defaultModel = "";
  const setDefaultModel = (cand) => {
    if (!defaultModel && cand) defaultModel = cand;
  };

  const cfgPaths = [];
  const seenCfg = new Set();
  const pushCfgPath = (p) => {
    if (!p) return;
    const norm = os.platform() === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
    if (!seenCfg.has(norm)) {
      seenCfg.add(norm);
      cfgPaths.push(p);
    }
  };
  if (env?.OPENCODE_CONFIG?.trim()) {
    pushCfgPath(resolveUserPath(env.OPENCODE_CONFIG, homeDir));
  }
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  for (const loc of locations) {
    for (const p of loc.configPaths || []) pushCfgPath(p);
    if (loc.opencodeConfigDir) {
      pushCfgPath(path.join(loc.opencodeConfigDir, "opencode.json"));
    }
  }

  for (const cfgPath of cfgPaths) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg || typeof cfg !== "object") continue;
    const dm = String(cfg.model || "").trim();
    if (dm) {
      setDefaultModel(dm);
      addUniqueModel(models, seen, { id: dm, label: dm });
    }
    if (cfg.small_model) {
      const sm = String(cfg.small_model).trim();
      addUniqueModel(models, seen, { id: sm, label: sm });
    }
    if (cfg.provider && typeof cfg.provider === "object") {
      for (const [provId, prov] of Object.entries(cfg.provider)) {
        const provModels = prov?.models && typeof prov.models === "object" ? Object.entries(prov.models) : [];
        for (const [mid, mObj] of provModels) {
          const fullId = mid.includes("/") ? mid : `${provId}/${mid}`;
          addUniqueModel(models, seen, { id: fullId, label: mObj?.name || fullId });
        }
      }
    }
  }

  for (const loc of locations) {
    if (loc.hasDb && loc.dbPath) {
      addOpenCodeDbRecentModels(loc.dbPath, models, seen, setDefaultModel);
    }
  }

  return {
    engine: "opencode",
    defaultModel,
    defaultEffort: "",
    models,
    efforts: [],
    supportsEffort: false,
    effortType: "none",
  };
}

function discoverPiCatalog(homeDir) {
  const piAgentDir = path.join(homeDir, ".pi", "agent");
  const settings = readJsonSafe(path.join(piAgentDir, "settings.json")) || {};
  const modelsJson = readJsonSafe(path.join(piAgentDir, "models.json")) || {};
  const defaultProvider = String(settings.defaultProvider || "").trim();
  const defaultModelId = String(settings.defaultModel || "").trim();
  const defaultModel =
    defaultModelId && defaultProvider && !defaultModelId.includes("/")
      ? `${defaultProvider}/${defaultModelId}`
      : defaultModelId;
  const models = [];
  const seen = new Set();
  if (defaultModel) {
    addUniqueModel(models, seen, { id: defaultModel, label: defaultModel });
  }
  const providers = modelsJson.providers && typeof modelsJson.providers === "object" ? modelsJson.providers : {};
  for (const [provName, provCfg] of Object.entries(providers)) {
    const provModels = Array.isArray(provCfg?.models) ? provCfg.models : [];
    for (const m of provModels) {
      const mid = String(m?.id || m || "").trim();
      if (!mid) continue;
      const fullId = mid.includes("/") ? mid : `${provName}/${mid}`;
      addUniqueModel(models, seen, { id: fullId, label: m?.name || fullId });
    }
  }
  const defaultEffort = normalizeEffortToken(settings.defaultThinkingLevel || "");
  const hasPiConfig = Boolean(defaultModel || defaultEffort || models.length > 0 || existsSync(piAgentDir));
  return {
    engine: "pi",
    defaultModel,
    defaultEffort,
    models,
    efforts: hasPiConfig ? PI_DEFAULT_EFFORTS : [],
    supportsEffort: hasPiConfig,
    effortType: hasPiConfig ? "effort" : "none",
  };
}

function discoverZCodeCatalog(homeDir) {
  const models = [];
  const seen = new Set();
  let defaultModel = "";
  let defaultEffort = "";

  for (const rel of [
    path.join(".zcode", "v2", "provider_config.json"),
    path.join(".zcode", "cli", "provider_config.json"),
  ]) {
    const cfg = readJsonSafe(path.join(homeDir, rel));
    if (!cfg || typeof cfg !== "object") continue;
    const root = cfg.config && typeof cfg.config === "object" ? cfg.config : cfg;
    const sel = root.defaultModelSelection || cfg.defaultModelSelection;
    const def = String(sel?.modelId || sel?.model || root.defaultModel || cfg.defaultModel || root.model || cfg.model || "").trim();
    if (def && !defaultModel) defaultModel = def;
    const defEff = normalizeEffortToken(sel?.options?.reasoningLevel || root.defaultReasoningLevel || cfg.defaultReasoningLevel || "");
    if (defEff && !defaultEffort) defaultEffort = defEff;
    const modelRulesObj = root.modelConfigRules || cfg.modelConfigRules;
    const rules = [
      ...(Array.isArray(modelRulesObj?.providerModelRules) ? modelRulesObj.providerModelRules : []),
      ...(Array.isArray(modelRulesObj?.manualProviderModelRules) ? modelRulesObj.manualProviderModelRules : []),
    ];
    for (const r of rules) {
      if (r?.enabled === false) continue;
      const mid = String(r?.modelId || r?.id || "").trim();
      if (mid) addUniqueModel(models, seen, { id: mid, label: r?.name || mid });
    }
  }

  const botsCache = readJsonSafe(path.join(homeDir, ".zcode", "v2", "bots-model-cache.v2.json"));
  if (Array.isArray(botsCache)) {
    for (const item of botsCache) {
      const mid = String(item?.modelId || item?.id || "").trim();
      if (mid) addUniqueModel(models, seen, { id: mid, label: item?.name || mid });
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    addUniqueModel(models, seen, { id: defaultModel, label: defaultModel });
  }

  const hasReasoning = Boolean(defaultEffort);
  return {
    engine: "zcode",
    defaultModel,
    defaultEffort,
    models,
    efforts: hasReasoning ? ["low", "medium", "high"] : [],
    supportsEffort: hasReasoning,
    effortType: hasReasoning ? "effort" : "none",
  };
}

function discoverGeminiCatalog(homeDir, probe) {
  const settings = readJsonSafe(path.join(homeDir, ".gemini", "settings.json")) || {};
  const rawModel = typeof settings.model === "string" ? settings.model : settings.model?.name || settings.defaultModel || "";
  const defaultModel = String(rawModel || "").trim();
  const models = [];
  const seen = new Set();
  if (defaultModel) {
    addUniqueModel(models, seen, { id: defaultModel, label: defaultModel });
  }
  if (probe?.cliInstalled || probe?.installed || probe?.available || existsSync(path.join(homeDir, ".gemini"))) {
    for (const [id, label] of [
      ["gemini-2.5-pro", "Gemini 2.5 Pro"],
      ["gemini-2.5-flash", "Gemini 2.5 Flash"],
      ["gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite"],
    ]) {
      addUniqueModel(models, seen, { id, label });
    }
  }
  return {
    engine: "gemini",
    defaultModel,
    defaultEffort: "",
    models,
    efforts: [],
    supportsEffort: false,
    effortType: "none",
  };
}

function discoverWorkBuddyCatalog(homeDir) {
  const models = [];
  const seen = new Set();
  let defaultModel = "";
  let defaultEffort = "";
  for (const rel of [
    path.join(".codebuddy", "settings.json"),
    path.join(".workbuddy", "settings.json"),
    path.join(".codebuddy", "config.json"),
  ]) {
    const cfg = readJsonSafe(path.join(homeDir, rel));
    if (!cfg || typeof cfg !== "object") continue;
    const def = String(cfg.defaultModel || cfg.model || "").trim();
    if (def && !defaultModel) defaultModel = def;
    if (def) addUniqueModel(models, seen, { id: def, label: def });
    const eff = normalizeEffortToken(cfg.effortLevel || cfg.reasoningEffort || cfg.defaultEffort || "");
    if (eff && !defaultEffort) defaultEffort = eff;
    if (Array.isArray(cfg.models)) {
      for (const m of cfg.models) {
        if (typeof m === "string" && m.trim()) {
          addUniqueModel(models, seen, { id: m.trim(), label: m.trim() });
        } else if (m && typeof m === "object") {
          const mid = String(m.id || m.modelId || m.model || "").trim();
          if (mid) addUniqueModel(models, seen, { id: mid, label: String(m.label || m.name || mid).trim() });
        }
      }
    }
  }
  return {
    engine: "workbuddy",
    defaultModel,
    defaultEffort,
    models,
    efforts: [],
    supportsEffort: false,
    effortType: "none",
  };
}

export function readOpenCodeNativeDefaultModel(homeDir = os.homedir(), env = process.env) {
  const cfgPaths = [];
  const seenCfg = new Set();
  const pushCfgPath = (p) => {
    if (!p) return;
    const norm = os.platform() === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
    if (!seenCfg.has(norm)) {
      seenCfg.add(norm);
      cfgPaths.push(p);
    }
  };
  if (env?.OPENCODE_CONFIG?.trim()) {
    pushCfgPath(resolveUserPath(env.OPENCODE_CONFIG, homeDir));
  }
  if (env?.XDG_CONFIG_HOME?.trim()) {
    pushCfgPath(path.join(resolveUserPath(env.XDG_CONFIG_HOME, homeDir), "opencode", "opencode.json"));
  }
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  for (const loc of locations) {
    for (const p of loc.configPaths || []) pushCfgPath(p);
    if (loc.opencodeConfigDir) {
      pushCfgPath(path.join(loc.opencodeConfigDir, "opencode.json"));
    }
  }
  for (const cfgPath of cfgPaths) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg || typeof cfg !== "object") continue;
    const dm = String(cfg.model || "").trim();
    if (dm) return dm;
  }
  return "";
}

export function resolveEngineNativeDefaultModelAndEffort(
  engine,
  { homeDir = os.homedir(), env = process.env, dshHome = "" } = {}
) {
  const eng = normalizeEngineKeyForLookup(engine);
  const effectiveHome = homeDir || os.homedir();
  if (!eng) return { model: "", effort: "" };

  if (eng === "antigravity") {
    const res = resolveAntigravityModelAndEffort({ homeDir: effectiveHome, env: {}, allowDefaultFallback: true });
    return { model: res.slugModel || res.enumModel || "", effort: res.effort || "" };
  }
  if (eng === "codex") {
    const c = discoverCodexCatalog(effectiveHome, env);
    return { model: c.defaultModel || "", effort: c.defaultEffort || "" };
  }
  if (eng === "claude") {
    const c = discoverClaudeCatalog(effectiveHome, null, env);
    return { model: c.defaultModel || "", effort: c.defaultEffort || "" };
  }
  if (eng === "opencode") {
    return { model: readOpenCodeNativeDefaultModel(effectiveHome, env), effort: "" };
  }
  if (eng === "dsh") {
    const c = discoverDshCatalog(effectiveHome, env, dshHome);
    return { model: c.defaultModel || "", effort: "" };
  }
  if (eng === "zcode") {
    const c = discoverZCodeCatalog(effectiveHome);
    return { model: c.defaultModel || "", effort: c.defaultEffort || "" };
  }
  if (eng === "workbuddy") {
    const c = discoverWorkBuddyCatalog(effectiveHome);
    return { model: c.defaultModel || "", effort: c.defaultEffort || "" };
  }
  if (eng === "gemini") {
    const c = discoverGeminiCatalog(effectiveHome, null);
    return { model: c.defaultModel || "", effort: "" };
  }
  if (eng === "pi") {
    const c = discoverPiCatalog(effectiveHome);
    return { model: c.defaultModel || "", effort: c.defaultEffort || "" };
  }
  if (eng === "factory-droid") {
    const fac = readJsonSafe(path.join(effectiveHome, ".factory", "settings.json")) || {};
    return {
      model: String(fac.model || fac.defaultModel || "").trim(),
      effort: normalizeEffortToken(fac.reasoningEffort || fac.effort || ""),
    };
  }
  if (eng === "openclaw") {
    for (const ocDir of [".openclaw", ".moltbot", ".clawdbot"]) {
      const base = path.join(effectiveHome, ocDir);
      if (!existsSync(base)) continue;
      const cfg =
        readJsonSafe(path.join(base, "openclaw.json")) ||
        readJsonSafe(path.join(base, "moltbot.json")) ||
        readJsonSafe(path.join(base, "clawdbot.json")) ||
        {};
      const dm = String(cfg?.agents?.defaults?.model?.primary || cfg?.agents?.defaults?.model || cfg?.model || "").trim();
      if (dm) return { model: dm, effort: "" };
    }
    return { model: "", effort: "" };
  }
  if (eng === "hermes") {
    const raw = readTextSafe(path.join(effectiveHome, ".hermes", "config.yaml"));
    const m = raw.match(/^\s*default\s*:\s*["']?([^"'\r\n#]+)["']?/m) || raw.match(/^\s*model\s*:\s*["']?([^"'\r\n#]+)["']?/m);
    return { model: m ? m[1].trim() : "", effort: "" };
  }
  return { model: "", effort: "" };
}

export function resolveEngineDispatchDefaults(
  engine,
  {
    model = "",
    effort = "",
    homeDir = os.homedir(),
    env = process.env,
    dshHome = "",
    allowNativeFallback = true,
  } = {}
) {
  const eng = normalizeEngineKeyForLookup(engine);
  const explicitModel = String(model || "").trim();
  const explicitEffort = normalizeEffortToken(effort);
  if (eng === "antigravity") {
    const ag = resolveAntigravityModelAndEffort({
      model: explicitModel,
      effort: explicitEffort,
      homeDir,
      env,
      allowDefaultFallback: allowNativeFallback,
    });
    return {
      model: ag.slugModel || ag.enumModel || "",
      effort: ag.effort || "",
      source: ag.source,
      antigravity: ag,
    };
  }
  const envModel = !explicitModel ? resolveEngineDefaultModelOverride(eng, env) : "";
  const envEffort = !explicitEffort ? resolveEngineDefaultEffortOverride(eng, env) : "";
  const native =
    allowNativeFallback && (!explicitModel && !envModel || !explicitEffort && !envEffort)
      ? resolveEngineNativeDefaultModelAndEffort(eng, { homeDir, env, dshHome })
      : { model: "", effort: "" };
  const resolvedModel = explicitModel || envModel || (allowNativeFallback ? native.model : "");
  const resolvedEffort = explicitEffort || envEffort || (allowNativeFallback ? native.effort : "");
  const source = explicitModel
    ? "explicit"
    : envModel
    ? "env"
    : resolvedModel
    ? "native_config"
    : "none";
  return {
    model: resolvedModel,
    effort: resolvedEffort,
    source,
  };
}

function mergeAcpSessionOptions(catalogByEngine, acpManager) {
  if (!acpManager?.clients) return;
  for (const entry of acpManager.clients.values()) {
    const eng = String(entry?.engine || "").trim().toLowerCase();
    const sid = entry?.acpSessionId;
    if (!eng || !sid || !entry?.client?._sessions) continue;
    const st = entry.client._sessions.get(sid);
    if (!st) continue;

    let item = catalogByEngine[eng];
    if (!item) {
      item = {
        engine: eng,
        defaultModel: "",
        defaultEffort: "",
        models: [],
        efforts: [],
        supportsEffort: false,
        effortType: "none",
      };
      catalogByEngine[eng] = item;
    }

    const seen = new Set(item.models.map((m) => m.id));
    if (st.models?.currentModelId && !item.defaultModel) {
      item.defaultModel = String(st.models.currentModelId);
    }
    if (Array.isArray(st.models?.availableModels)) {
      for (const m of st.models.availableModels) {
        addUniqueModel(item.models, seen, { id: m.modelId || m.id, label: m.name || m.modelId || m.id });
      }
    }
    if (Array.isArray(st.configOptions)) {
      for (const opt of st.configOptions) {
        const cat = String(opt?.category || opt?.id || "").toLowerCase();
        if (cat === "model" && Array.isArray(opt.options)) {
          if (opt.currentValue && !item.defaultModel) item.defaultModel = String(opt.currentValue);
          for (const v of opt.options) {
            addUniqueModel(item.models, seen, { id: v.value || v.id, label: v.name || v.value });
          }
        } else if ((cat === "thought_level" || cat === "reasoning_effort" || cat === "effort") && Array.isArray(opt.options)) {
          const vals = opt.options.map((v) => normalizeEffortToken(v.value || v.id)).filter(Boolean);
          if (vals.length > 0) {
            item.efforts = Array.from(new Set([...item.efforts, ...vals]));
            item.supportsEffort = true;
            item.effortType = "effort";
            if (opt.currentValue && !item.defaultEffort) {
              item.defaultEffort = normalizeEffortToken(opt.currentValue);
            }
          }
        }
      }
    }
  }
}

function resolveLocalAgyBin(homeDir, agyProbe) {
  if (agyProbe?.hasAgyCli && /agy/i.test(agyProbe?.executable || "")) {
    return agyProbe.executable;
  }
  if (agyProbe?.hasAgyCli) {
    const localAgy =
      process.platform === "win32"
        ? path.join(process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), "agy", "bin", "agy.exe")
        : path.join(homeDir, ".local", "bin", "agy");
    if (existsSync(localAgy)) return localAgy;
    const found = findExecutable(["agy"], [process.env.AGY_BIN || ""]);
    if (found) return found;
  }
  return "";
}

export function getEngineModelCatalogSync({ homeDir = os.homedir(), env = process.env, probes = [], acpManager = null, agyBin: agyBinOverride = "" } = {}) {
  const probeMap = new Map((Array.isArray(probes) ? probes : []).map((p) => [p.engine, p]));
  const agyProbe = probeMap.get("antigravity");
  const agyBin = agyBinOverride || resolveLocalAgyBin(homeDir, agyProbe);
  const cachedAgyModels = agyBin ? agyModelsCache.get(agyBin)?.models || [] : [];
  const cachedHubConfigs = agyHubConfigsCache.get(String(homeDir || os.homedir()))?.data || null;

  const catalog = {
    codex: discoverCodexCatalog(homeDir, env),
    claude: discoverClaudeCatalog(homeDir, probeMap.get("claude"), env),
    antigravity: discoverAntigravityCatalog(homeDir, agyProbe, cachedAgyModels, cachedHubConfigs, env),
    dsh: discoverDshCatalog(homeDir, env),
    opencode: discoverOpenCodeCatalog(homeDir, env),
    pi: discoverPiCatalog(homeDir),
    zcode: discoverZCodeCatalog(homeDir),
    gemini: discoverGeminiCatalog(homeDir, probeMap.get("gemini")),
    workbuddy: discoverWorkBuddyCatalog(homeDir),
  };

  const facSettings = readJsonSafe(path.join(homeDir, ".factory", "settings.json"));
  const facDefaultModel = String(facSettings?.model || facSettings?.defaultModel || "").trim();
  if (facDefaultModel || probeMap.has("factory-droid") || existsSync(path.join(homeDir, ".factory"))) {
    catalog["factory-droid"] = {
      engine: "factory-droid",
      defaultModel: facDefaultModel,
      defaultEffort: normalizeEffortToken(facSettings?.reasoningEffort || ""),
      models: facDefaultModel ? [{ id: facDefaultModel, label: facDefaultModel }] : [],
      efforts: ["low", "medium", "high"],
      supportsEffort: true,
      effortType: "effort",
    };
  }

  for (const ocDir of [".openclaw", ".moltbot", ".clawdbot"]) {
    const base = path.join(homeDir, ocDir);
    if (!existsSync(base)) continue;
    const cfg =
      readJsonSafe(path.join(base, "openclaw.json")) ||
      readJsonSafe(path.join(base, "moltbot.json")) ||
      readJsonSafe(path.join(base, "clawdbot.json")) ||
      {};
    const defModel = String(
      cfg?.agents?.defaults?.model?.primary || cfg?.agents?.defaults?.model || cfg?.model || ""
    ).trim();
    if (defModel || probeMap.has("openclaw")) {
      catalog.openclaw = {
        engine: "openclaw",
        defaultModel: defModel,
        defaultEffort: "",
        models: defModel ? [{ id: defModel, label: defModel }] : [],
        efforts: [],
        supportsEffort: false,
        effortType: "none",
      };
      break;
    }
  }

  if (existsSync(path.join(homeDir, ".hermes")) || probeMap.has("hermes")) {
    let hermesModel = "";
    try {
      const yamlPath = path.join(homeDir, ".hermes", "config.yaml");
      if (existsSync(yamlPath)) {
        const raw = readFileSync(yamlPath, "utf8");
        const m = raw.match(/^\s*default\s*:\s*["']?([^"'\r\n#]+)["']?/m) || raw.match(/^\s*model\s*:\s*["']?([^"'\r\n#]+)["']?/m);
        if (m) hermesModel = m[1].trim();
      }
    } catch {}
    catalog.hermes = {
      engine: "hermes",
      defaultModel: hermesModel,
      defaultEffort: "",
      models: hermesModel ? [{ id: hermesModel, label: hermesModel }] : [],
      efforts: [],
      supportsEffort: false,
      effortType: "none",
    };
  }

  for (const p of Array.isArray(probes) ? probes : []) {
    if (!catalog[p.engine]) {
      catalog[p.engine] = {
        engine: p.engine,
        defaultModel: "",
        defaultEffort: "",
        models: [],
        efforts: [],
        supportsEffort: false,
        effortType: "none",
      };
    }
  }

  mergeAcpSessionOptions(catalog, acpManager);

  for (const [eng, item] of Object.entries(catalog)) {
    if (!item || typeof item !== "object" || eng === "antigravity") continue;
    const envModel = resolveEngineDefaultModelOverride(eng, env);
    const envEffort = resolveEngineDefaultEffortOverride(eng, env);
    if (envModel) {
      item.defaultModel = envModel;
      const seen = new Set((item.models || []).map((m) => m.id));
      if (!seen.has(envModel)) {
        addUniqueModel(item.models, seen, {
          id: envModel,
          label: envModel,
          ...(Array.isArray(item.efforts) && item.efforts.length > 0 ? { efforts: item.efforts } : {}),
          ...(envEffort || item.defaultEffort ? { defaultEffort: envEffort || item.defaultEffort } : {}),
        });
      }
    }
    if (envEffort) {
      item.defaultEffort = envEffort;
      if (!Array.isArray(item.efforts)) item.efforts = [];
      if (!item.efforts.includes(envEffort)) {
        item.efforts = [...item.efforts, envEffort];
      }
      item.supportsEffort = true;
      item.effortType = "effort";
    }
  }

  return catalog;
}

export async function getEngineModelCatalog({
  homeDir = os.homedir(),
  env = process.env,
  probes = [],
  acpManager = null,
  force = false,
  findAgyBin = null,
  execFileFn = execFileAsync,
} = {}) {
  const probeMap = new Map((Array.isArray(probes) ? probes : []).map((p) => [p.engine, p]));
  const agyProbe = probeMap.get("antigravity");
  let agyBin = typeof findAgyBin === "function" ? findAgyBin() : "";
  if (!agyBin) {
    agyBin = resolveLocalAgyBin(homeDir, agyProbe);
  }

  const tasks = [fetchAgyHubModelConfigsCached(homeDir, { force })];
  if (agyBin) {
    tasks.push(fetchAgyModelsCached(agyBin, { force, execFileFn }));
  }
  await Promise.all(tasks);

  return getEngineModelCatalogSync({ homeDir, env, probes, acpManager, agyBin });
}
