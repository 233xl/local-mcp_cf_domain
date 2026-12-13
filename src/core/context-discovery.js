import { existsSync, lstatSync, realpathSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { platformLabel } from "./config.js";
import { resolveRuntimeLocale } from "../ui/copy.js";
import { resolveActiveShellInfo } from "./shell-resolve.js";
import { TOOL_CATALOG, resolveCatalogSkillDir } from "./tool-catalog.js";
import { scanAgentEcosystem } from "../agents/ecosystem-discovery.js";

const SKILLS_CACHE_TTL_MS = 5000;
const skillsCache = new Map();
const guideCache = new Map();

export function invalidateDiscoveryCache() {
  skillsCache.clear();
  guideCache.clear();
}

export function getStandardSkillCandidates(homedir = os.homedir()) {
  const candidates = TOOL_CATALOG.map((entry) => ({
    id: entry.id,
    label: entry.label,
    dir: resolveCatalogSkillDir(entry, homedir),
  }));
  const seenDirs = new Set(
    candidates.map((c) => (process.platform === "win32" ? path.resolve(c.dir).toLowerCase() : path.resolve(c.dir)))
  );
  const usedIds = new Set(candidates.map((c) => c.id));
  try {
    const eco = scanAgentEcosystem({ home: homedir });
    for (const sk of eco.dynamicSkills || []) {
      const resolved = path.resolve(sk.dir);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      let candId = sk.engine;
      let idx = 2;
      while (usedIds.has(candId)) {
        candId = `${sk.engine}-${idx}`;
        idx += 1;
      }
      usedIds.add(candId);
      candidates.push({ id: candId, label: sk.label, dir: sk.dir });
    }
  } catch {}
  return candidates;
}

function meshPointsToPrimary(dir, primary) {
  const link = path.join(dir, "localmcp-mesh");
  try {
    return (
      lstatSync(link).isSymbolicLink() &&
      path.relative(realpathSync(link), realpathSync(path.join(primary, "localmcp-mesh"))) === ""
    );
  } catch {
    return false;
  }
}

function safeMtimeMs(targetPath) {
  try {
    return statSync(targetPath).mtimeMs || 0;
  } catch {
    return 0;
  }
}

function cleanSkillDescription(raw) {
  const trimmed = String(raw || "").trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

const CJK_CHAR_OR_PUNCT_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

function smartJoinYamlLines(lines) {
  let acc = "";
  for (const rawLine of lines) {
    const part = String(rawLine || "").trim();
    if (!part) continue;
    if (!acc) {
      acc = part;
      continue;
    }
    const prevChar = acc[acc.length - 1];
    const nextChar = part[0];
    const noSpace = CJK_CHAR_OR_PUNCT_RE.test(prevChar) && CJK_CHAR_OR_PUNCT_RE.test(nextChar);
    acc += noSpace ? part : ` ${part}`;
  }
  return acc.replace(/[ \t]+/g, " ").trim();
}

function unescapeDoubleQuotedYaml(inner) {
  return String(inner || "")
    .replace(/\\([\\/"nrt])/g, (_m, ch) => {
      if (ch === "n" || ch === "r" || ch === "t") return " ";
      return ch;
    })
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function extractSkillDescription(rawMarkdown) {
  const text = String(rawMarkdown ?? "").replace(/^\uFEFF/, "");
  const fmMatch = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return "";
  const lines = fmMatch[1].split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^description:[ \t]*(.*)$/);
    if (!m) continue;
    const inline = m[1].trim();

    if (!inline || /^([>|])(?:[+-]|\d+[+-]?|[+-]\d+)?(?:[ \t]+#.*)?$/.test(inline)) {
      const blockLines = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim() === "") continue;
        if (/^[ \t]+/.test(next)) {
          blockLines.push(next);
        } else {
          break;
        }
      }
      return cleanSkillDescription(smartJoinYamlLines(blockLines));
    }

    if (inline.startsWith('"')) {
      const findClosingDoubleQuote = (s) => {
        for (let k = 0; k < s.length; k += 1) {
          if (s[k] === "\\") {
            k += 1;
            continue;
          }
          if (s[k] === '"') return k;
        }
        return -1;
      };
      const firstBody = inline.slice(1);
      const closeIdx = findClosingDoubleQuote(firstBody);
      if (closeIdx >= 0) {
        return unescapeDoubleQuotedYaml(firstBody.slice(0, closeIdx));
      }
      const parts = [firstBody];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrim = lines[j].trim();
        const idx = findClosingDoubleQuote(nextTrim);
        if (idx >= 0) {
          parts.push(nextTrim.slice(0, idx));
          break;
        }
        parts.push(nextTrim);
      }
      return unescapeDoubleQuotedYaml(smartJoinYamlLines(parts));
    }

    if (inline.startsWith("'")) {
      const findClosingSingleQuote = (s) => {
        for (let k = 0; k < s.length; k += 1) {
          if (s[k] === "'") {
            if (s[k + 1] === "'") {
              k += 1;
              continue;
            }
            return k;
          }
        }
        return -1;
      };
      const firstBody = inline.slice(1);
      const closeIdx = findClosingSingleQuote(firstBody);
      if (closeIdx >= 0) {
        return firstBody.slice(0, closeIdx).replace(/''/g, "'").replace(/[ \t]+/g, " ").trim();
      }
      const parts = [firstBody];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrim = lines[j].trim();
        const idx = findClosingSingleQuote(nextTrim);
        if (idx >= 0) {
          parts.push(nextTrim.slice(0, idx));
          break;
        }
        parts.push(nextTrim);
      }
      return smartJoinYamlLines(parts).replace(/''/g, "'").trim();
    }

    const plainLines = [inline];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim()) break;
      if (/^[ \t]+\S/.test(next)) {
        plainLines.push(next);
      } else {
        break;
      }
    }
    return cleanSkillDescription(smartJoinYamlLines(plainLines));
  }

  return "";
}

export const MAX_PINNED_SKILLS = 10;

function normalizeDisabledSkills(disabledSkills) {
  const set = new Set();
  if (!disabledSkills) return set;
  const items =
    Array.isArray(disabledSkills) || disabledSkills instanceof Set
      ? disabledSkills
      : String(disabledSkills).split(",");
  for (const item of items) {
    const clean = String(item || "").trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function normalizePinnedSkills(pinnedSkills) {
  const seen = new Set();
  const list = [];
  if (!pinnedSkills) return list;
  const items =
    Array.isArray(pinnedSkills) || pinnedSkills instanceof Set
      ? pinnedSkills
      : String(pinnedSkills).split(",");
  for (const item of items) {
    const clean = String(item || "").trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
      if (list.length >= MAX_PINNED_SKILLS) break;
    }
  }
  return list;
}

export function discoverLocalSkills({
  homedir = os.homedir(),
  primarySkillDir = "",
  maxSkillsPreview = 15,
  useCache = false,
  disabledSkills = [],
  pinnedSkills = [],
  includeDisabled = false,
} = {}) {
  const primaryPath = path.resolve(primarySkillDir || path.join(homedir, ".agents", "skills"));
  const disabledSet = normalizeDisabledSkills(disabledSkills);
  const pinnedList = normalizePinnedSkills(pinnedSkills);
  const pinnedSet = new Set(pinnedList);
  const disabledCacheKey = Array.from(disabledSet).sort().join(",");
  const pinnedCacheKey = pinnedList.join(",");
  const cacheKey = `${homedir}|${primaryPath}|${maxSkillsPreview}|${includeDisabled ? 1 : 0}|${disabledCacheKey}|${pinnedCacheKey}`;
  if (useCache) {
    const hit = skillsCache.get(cacheKey);
    if (hit && Date.now() - hit.cachedAt < SKILLS_CACHE_TTL_MS && safeMtimeMs(primaryPath) === hit.primaryMtimeMs) {
      return hit.value;
    }
  }

  const candidates = getStandardSkillCandidates(homedir);
  const selected = candidates.find((item) => path.relative(item.dir, primaryPath) === "") || {
    id: "custom",
    label: "主目录",
    dir: primaryPath,
  };
  if (!candidates.includes(selected)) candidates.push(selected);
  const directories = [];
  let globalMostRecent = null;
  const realDirMemo = new Map();

  for (const item of candidates) {
    if (!item.dir || !existsSync(item.dir)) continue;

    let realItemDir = item.dir;
    try {
      realItemDir = realpathSync(item.dir);
    } catch {}

    // Deduplicate junctioned/symlinked directories that point to an already-scanned real directory!
    const cachedSkills = realDirMemo.get(realItemDir);
    let skills = [];
    if (cachedSkills) {
      skills = cachedSkills.map((s) => ({ ...s, sourceId: item.id, sourceLabel: item.label }));
    } else {
      let entries = [];
      try {
        entries = readdirSync(item.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const realSkillMemo = new Map();
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillDir = path.join(item.dir, entry.name);
        const skillMd = path.join(skillDir, "SKILL.md");
        if (!existsSync(skillMd)) continue;

        let description = "";
        let updatedAtMs = 0;
        let realMd = skillMd;
        try {
          realMd = realpathSync(skillMd);
        } catch {}
        const memo = realSkillMemo.get(realMd);
        if (memo) {
          description = memo.description;
          updatedAtMs = memo.updatedAtMs;
        } else {
          try {
            description = extractSkillDescription(readFileSync(skillMd, "utf8"));
          } catch {}
          updatedAtMs = Math.max(safeMtimeMs(skillDir), safeMtimeMs(skillMd));
          realSkillMemo.set(realMd, { description, updatedAtMs });
        }

        const skillInfo = {
          name: entry.name,
          description,
          sourceId: item.id,
          sourceLabel: item.label,
          path: skillMd,
          dirPath: skillDir,
          updatedAtMs,
          updatedAt: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : "",
        };
        skills.push(skillInfo);
      }
      skills.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.name.localeCompare(b.name));
      realDirMemo.set(realItemDir, skills);
    }

    const isExposed = (skill) => !disabledSet.has(String(skill?.name || "").trim().toLowerCase());
    const isPinned = (skill) => pinnedSet.has(String(skill?.name || "").trim().toLowerCase());
    for (const skillInfo of skills) {
      if (isExposed(skillInfo) && (!globalMostRecent || skillInfo.updatedAtMs > globalMostRecent.updatedAtMs)) {
        globalMostRecent = skillInfo;
      }
    }
    const visibleSkills = (includeDisabled ? skills : skills.filter(isExposed)).slice().sort((a, b) => {
      const pa = isPinned(a) ? 0 : 1;
      const pb = isPinned(b) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return b.updatedAtMs - a.updatedAtMs || a.name.localeCompare(b.name);
    });

    const latestUpdatedAtMs = Math.max(safeMtimeMs(item.dir), visibleSkills[0]?.updatedAtMs || 0);
    directories.push({
      id: item.id,
      label: item.label,
      path: item.dir,
      linked: lstatSync(item.dir).isSymbolicLink() || meshPointsToPrimary(item.dir, primaryPath),
      hasMesh: skills.some((s) => s.name === "localmcp-mesh"),
      skillCount: visibleSkills.length,
      latestUpdatedAtMs,
      latestUpdatedAt: latestUpdatedAtMs > 0 ? new Date(latestUpdatedAtMs).toISOString() : "",
      _skills: visibleSkills,
    });
  }

  directories.sort((a, b) => b.latestUpdatedAtMs - a.latestUpdatedAtMs || b.skillCount - a.skillCount);

  const primary = directories.find((item) => item.id === selected.id) || {
    ...selected,
    path: primaryPath,
    skillCount: 0,
    _skills: [],
  };
  const activeDirectory = {
    id: primary.id,
    label: primary.label,
    path: primary.path,
    skillCount: primary.skillCount,
    latestUpdatedAt: primary.latestUpdatedAt,
    skills: primary._skills.slice(0, maxSkillsPreview).map((s) => s.name),
  };
  const recognized = new Map();
  for (const dir of [primary, ...directories]) {
    for (const s of dir._skills) {
      if (!recognized.has(s.name)) {
        const lowerName = String(s.name || "").trim().toLowerCase();
        recognized.set(s.name, {
          name: s.name,
          description: s.description,
          path: s.path,
          dirPath: s.dirPath,
          exposed: !disabledSet.has(lowerName),
          pinned: pinnedSet.has(lowerName),
        });
      }
    }
  }

  const mostRecentSkill = globalMostRecent
    ? {
        name: globalMostRecent.name,
        sourceLabel: globalMostRecent.sourceLabel,
        path: globalMostRecent.path,
        dirPath: globalMostRecent.dirPath,
        updatedAt: globalMostRecent.updatedAt,
      }
    : null;

  const result = {
    skills: [...recognized.values()].sort(
      (a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1) || a.name.localeCompare(b.name)
    ),
    directories: directories.map(({ _skills, latestUpdatedAtMs: _ms, ...rest }) => ({
      ...rest,
      skills: _skills
        .map(({ name, description, path: skillPath, dirPath }) => {
          const lowerName = String(name || "").trim().toLowerCase();
          return {
            name,
            description,
            path: skillPath,
            dirPath,
            exposed: !disabledSet.has(lowerName),
            pinned: pinnedSet.has(lowerName),
          };
        })
        .sort((a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1) || a.name.localeCompare(b.name)),
    })),
    activeDirectory,
    mostRecentSkill,
  };

  if (useCache) {
    skillsCache.set(cacheKey, {
      cachedAt: Date.now(),
      primaryMtimeMs: safeMtimeMs(primaryPath),
      value: result,
    });
  }
  return result;
}

export function parseGuideRaw(rawText, guideFilePath = "") {
  const raw = String(rawText ?? "");
  const allRules = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith(">"))
    .map((line) => (line.startsWith("- ") ? line.slice(2).trim() : line))
    .filter(Boolean);
  const rules = allRules.slice(0, 30);
  return {
    path: guideFilePath || "",
    exists: allRules.length > 0 || raw.trim().length > 0,
    rules,
    totalRules: allRules.length,
    truncated: allRules.length > 30,
    raw: raw.trim(),
  };
}

export function loadGuideState(guideFilePath) {
  if (!guideFilePath || !existsSync(guideFilePath)) {
    return { path: guideFilePath || "", exists: false, rules: [], totalRules: 0, truncated: false, raw: "" };
  }
  try {
    const mtimeMs = statSync(guideFilePath).mtimeMs;
    const hit = guideCache.get(guideFilePath);
    if (hit && hit.mtimeMs === mtimeMs) return hit.value;
    const parsed = parseGuideRaw(readFileSync(guideFilePath, "utf8"), guideFilePath);
    guideCache.set(guideFilePath, { mtimeMs, value: parsed });
    return parsed;
  } catch (err) {
    return {
      path: guideFilePath,
      exists: true,
      rules: [],
      totalRules: 0,
      truncated: false,
      raw: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isWindowsPowerShellActive(platform, shellInfo) {
  if (platform !== "win32" || !shellInfo || shellInfo.available === false) return false;
  return shellInfo.activeShell === "pwsh" || shellInfo.activeShell === "powershell";
}

function buildWindowsPowerShellRules(locale, shellVersion) {
  const ver = shellVersion || "PowerShell";
  if (locale === "en") {
    return [
      `Active shell is ${ver}; run_shell auto-runs UTF-8 .ps1, no cmd /c or nested powershell -Command.`,
      "Use single-quoted @'...'@ piped to node - / python - or temp files for multiline/quoted code.",
      "Avoid <<'EOF' heredoc; add .exe for ls/cat/rm/grep conflicts or use shell: \"gitbash\".",
      "Read powershell-windows Skill on demand for complex scripts or troubleshooting.",
    ];
  }
  if (locale === "ja") {
    return [
      `現在 ${ver} で稼働中（UTF-8 .ps1 自動実行）。cmd /c や powershell -Command の入れ子不要。`,
      "複数行・引用符付きコードは @'...'@ を node - / python - へパイプするか一時ファイルを使用。",
      "<<'EOF' は避け、ls/cat/rm/grep 競合時は .exe 付与または shell: \"gitbash\" を指定。",
      "複雑なスクリプトや不具合対応時は必要に応じて powershell-windows Skill を参照。",
    ];
  }
  return [
    `当前已运行在 ${ver}，已自动经临时 UTF-8 .ps1 执行，无需套 cmd /c 或 powershell -Command。`,
    "多行或含引号内联代码用 @'...'@ 管道喂给 node -/python - 或写临时文件。",
    "避免 <<'EOF' heredoc；遇 ls/cat/rm/grep 别名冲突加 .exe 或改用 shell: \"gitbash\"。",
    "复杂脚本与排障按需读取 powershell-windows Skill。",
  ];
}

export function buildDefaultHints(platform = process.platform, localePref = "auto", shellInfo = null) {
  const locale = resolveRuntimeLocale(localePref);
  const editHint =
    locale === "en"
      ? "Prefer edit_file or apply_patch over full-file write_file overwrites; use search_files for indexed lookup (skips worktrees/node_modules/build/caches by default; pass filterDirs: false to disable) and read_file offset/limit for large files."
      : locale === "ja"
      ? "既存ファイルの変更には edit_file または apply_patch を優先し、search_files（既定で worktrees/node_modules/build 等を除外、filterDirs: false で解除）と read_file (offset/limit) を活用してください。"
      : "改代码优先用 edit_file 或 apply_patch；找文件用 search_files 毫秒索引（默认过滤 worktrees/node_modules/build 等大目录，传 filterDirs: false 可关闭），读大文件用 read_file 分页。";

  if (isWindowsPowerShellActive(platform, shellInfo)) {
    return [editHint, ...buildWindowsPowerShellRules(locale, shellInfo.shellVersion)];
  }

  if (platform === "win32") {
    const active = shellInfo?.activeShell;
    if (locale === "en") {
      const shellLine =
        active === "gitbash"
          ? "Default shell is Git Bash (use run_powershell or shell: \"pwsh\" for PowerShell); move deleted files to Recycle Bin."
          : active === "cmd"
          ? "Default shell is CMD (use run_powershell or shell: \"pwsh\" for PowerShell); move deleted files to Recycle Bin."
          : "Use run_shell or run_powershell; move deleted files to Recycle Bin.";
      return [editHint, shellLine];
    }
    if (locale === "ja") {
      const shellLine =
        active === "gitbash"
          ? "既定シェルは Git Bash（PowerShell は run_powershell / shell: \"pwsh\"）；削除時はゴミ箱へ。"
          : active === "cmd"
          ? "既定シェルは CMD（PowerShell は run_powershell / shell: \"pwsh\"）；削除時はゴミ箱へ。"
          : "スクリプト実行には run_shell / run_powershell を使用し、削除時はゴミ箱へ移動してください。";
      return [editHint, shellLine];
    }
    const shellLine =
      active === "gitbash"
        ? "默认终端为 Git Bash（如需 PowerShell 用 run_powershell 或 shell: \"pwsh\"）；删文件优先移入回收站。"
        : active === "cmd"
        ? "默认终端为 CMD（如需 PowerShell 用 run_powershell 或 shell: \"pwsh\"）；删文件优先移入回收站。"
        : "终端执行用 run_shell 或 run_powershell；删文件优先移入回收站。";
    return [editHint, shellLine];
  }

  if (locale === "en") {
    return [editHint, "Use run_shell (bash/zsh -lc); move deleted files to Trash."];
  }
  if (locale === "ja") {
    return [editHint, "シェル実行には run_shell（bash/zsh -lc）を使用し、削除時はゴミ箱へ移動してください。"];
  }
  return [editHint, "终端执行用 run_shell（原生 bash/zsh -lc）；删文件优先移入废纸篓。"];
}

const MAX_GLOBAL_INSTRUCTION_CHARS = 6000;

export function getStandardInstructionCandidates(homedir = os.homedir()) {
  return [
    { id: "codex", label: "Codex", fileName: "AGENTS.md", path: path.join(homedir, ".codex", "AGENTS.md") },
    { id: "claude", label: "Claude Code", fileName: "CLAUDE.md", path: path.join(homedir, ".claude", "CLAUDE.md") },
    { id: "gemini", label: "Gemini", fileName: "GEMINI.md", path: path.join(homedir, ".gemini", "GEMINI.md") },
    { id: "antigravity", label: "Antigravity", fileName: "AGENTS.md", path: path.join(homedir, ".gemini", "AGENTS.md") },
    { id: "agents", label: "Agents", fileName: "AGENTS.md", path: path.join(homedir, ".agents", "AGENTS.md") },
    { id: "opencode", label: "OpenCode", fileName: "AGENTS.md", path: path.join(homedir, ".config", "opencode", "AGENTS.md") },
  ];
}

export function discoverGlobalInstructionFiles({ homedir = os.homedir(), selectedPath = "" } = {}) {
  const candidates = getStandardInstructionCandidates(homedir);
  const byCanonical = new Map();

  const missing = [];
  const register = (cand) => {
    if (!cand?.path) return;
    if (!existsSync(cand.path)) {
      if (cand.id !== "custom" && existsSync(path.dirname(cand.path))) {
        missing.push({
          id: cand.id,
          label: cand.label,
          fileName: cand.fileName || path.basename(cand.path),
          path: cand.path,
        });
      }
      return;
    }
    let st;
    try {
      st = statSync(cand.path);
      if (!st.isFile()) return;
    } catch {
      return;
    }
    let canonicalPath = cand.path;
    try {
      canonicalPath = realpathSync(cand.path);
    } catch {}
    const canonKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
    const existing = byCanonical.get(canonKey);
    if (existing) {
      if (cand.id !== "custom" && cand.label && !existing.sharedLabels.includes(cand.label)) {
        existing.sharedLabels.push(cand.label);
      }
      return;
    }
    let charCount = 0;
    try {
      charCount = readFileSync(cand.path, "utf8").trim().length;
    } catch {
      return;
    }
    if (charCount === 0) {
      if (cand.id !== "custom") {
        missing.push({
          id: cand.id,
          label: cand.label,
          fileName: cand.fileName || path.basename(cand.path),
          path: cand.path,
        });
      }
      return;
    }
    byCanonical.set(canonKey, {
      id: cand.id,
      label: cand.label,
      sharedLabels: [cand.label],
      fileName: cand.fileName || path.basename(cand.path),
      path: cand.path,
      canonicalPath,
      mtimeMs: st.mtimeMs || 0,
      size: st.size || 0,
      charCount,
    });
  };

  for (const cand of candidates) register(cand);

  const customPath = String(selectedPath || "").trim();
  if (customPath) {
    register({
      id: "custom",
      label: path.basename(customPath),
      fileName: path.basename(customPath),
      path: customPath,
    });
  }

  const files = Array.from(byCanonical.values()).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return {
    files,
    missing,
    latest: files[0] || null,
  };
}

export function resolveGlobalInstructionSource({ mode = "auto", filePath = "", homedir = os.homedir() } = {}) {
  const cleanMode = ["auto", "file", "none"].includes(String(mode || "").trim().toLowerCase())
    ? String(mode).trim().toLowerCase()
    : "auto";
  const cleanFile = String(filePath || "").trim();
  const discovered = discoverGlobalInstructionFiles({
    homedir,
    selectedPath: cleanMode === "file" ? cleanFile : "",
  });

  if (cleanMode === "none") {
    return {
      mode: "none",
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile: null,
      raw: "",
    };
  }

  let activeFile = null;
  if (cleanMode === "file" && cleanFile) {
    const targetKey = process.platform === "win32" ? path.resolve(cleanFile).toLowerCase() : path.resolve(cleanFile);
    activeFile =
      discovered.files.find((f) => {
        const fp = process.platform === "win32" ? path.resolve(f.path).toLowerCase() : path.resolve(f.path);
        const cp = process.platform === "win32" ? path.resolve(f.canonicalPath).toLowerCase() : path.resolve(f.canonicalPath);
        return fp === targetKey || cp === targetKey;
      }) || null;
  } else if (cleanMode === "auto") {
    activeFile = discovered.latest;
  }

  if (!activeFile || !existsSync(activeFile.path)) {
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile: null,
      raw: "",
    };
  }

  try {
    let raw = readFileSync(activeFile.path, "utf8").trim();
    if (raw.length > MAX_GLOBAL_INSTRUCTION_CHARS) {
      raw = `${raw.slice(0, MAX_GLOBAL_INSTRUCTION_CHARS).trimEnd()}\n... [truncated ${raw.length - MAX_GLOBAL_INSTRUCTION_CHARS} chars; full file: ${activeFile.path}]`;
    }
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile,
      raw,
    };
  } catch (err) {
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile,
      raw: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function buildServerInstructions({ config, guideRawOverride } = {}) {
  const osName = platformLabel(config.state.platform);
  const roots = config.state.allowedRoots.join(", ");
  const guide =
    guideRawOverride !== undefined
      ? parseGuideRaw(guideRawOverride, config.state.guideFilePath)
      : loadGuideState(config.state.guideFilePath);
  const guideSourceMode = String(config.state.guideSourceMode || "").trim().toLowerCase();
  const globalSource =
    guideSourceMode === "auto" || guideSourceMode === "file"
      ? resolveGlobalInstructionSource({
          mode: guideSourceMode,
          filePath: config.state.guideSourceFile || "",
          homedir: config.state.homedir || os.homedir(),
        })
      : { mode: "none", activeFile: null, raw: "", files: [] };
  const skills = discoverLocalSkills({
    primarySkillDir: config.state.primarySkillDir,
    disabledSkills: config.state.disabledSkills || [],
    pinnedSkills: config.state.pinnedSkills || [],
    maxSkillsPreview: 10,
    useCache: guideRawOverride === undefined,
  });
  const shellInfo = resolveActiveShellInfo(config.state);
  const defaults = buildDefaultHints(config.state.platform, config.state.uiLanguage || "auto", shellInfo);

  const lines = [
    `Connected to ${config.state.serverName} (${osName}, v${config.state.version}). Roots: ${roots}.`,
  ];

  if (globalSource.error) {
    lines.push("", `Warning: failed to read global instruction (${globalSource.activeFile?.path || globalSource.filePath}): ${globalSource.error}`);
  } else if (globalSource.activeFile && globalSource.raw) {
    lines.push("", `Priority global instruction (${globalSource.activeFile.path}):`, globalSource.raw);
  }

  if (guide.error) {
    lines.push("", `Warning: failed to read user guide (${guide.path}): ${guide.error}`);
  } else if (guide.rules.length > 0) {
    const header =
      globalSource.activeFile && globalSource.raw
        ? `Appended user guide (${guide.path}):`
        : `Priority user guide (${guide.path}):`;
    lines.push("", header, ...guide.rules.map((r) => `- ${r}`));
    if (guide.truncated) {
      lines.push(`... (${guide.totalRules - guide.rules.length} additional rule(s) omitted; read ${guide.path} for full list)`);
    }
  } else if (guide.path && !globalSource.raw) {
    lines.push("", `User guide (${guide.path}): empty.`);
  }

  const instrLocale = resolveRuntimeLocale(config.state.uiLanguage || "auto");
  const sessionPreviewHint =
    instrLocale === "en"
      ? "When agent_dispatch / agent_result returns a key-free sessionUrl (or build one from localmcp_info / agent_list sessionUrlTemplate + { engine, sessionId }), share it so the user can open Remote Workbench live."
      : instrLocale === "ja"
      ? "agent_dispatch / agent_result が返すキー不要の sessionUrl（または localmcp_info / agent_list の sessionUrlTemplate と { engine, sessionId } による連結URL）を共有すると、ユーザーはリモートワークベンチで即座にライブ確認できます。"
      : "拿到 agent_dispatch / agent_result 返回的无密钥 sessionUrl（或用 localmcp_info / agent_list 的 sessionUrlTemplate 拼接 { engine, sessionId }）时，可直接发给用户打开远程工作台实时预览或接管。";
  lines.push("", "Default working practices:", ...defaults.map((d) => `- ${d}`), `- ${sessionPreviewHint}`);

  if (skills.skills.length > 0) {
    const preview =
      skills.activeDirectory.skills.length > 0
        ? skills.activeDirectory.skills
        : skills.skills.slice(0, 10).map((s) => s.name);
    lines.push(
      "",
      `Local skills (${skills.skills.length} in ${skills.activeDirectory.path}): ${preview.join(", ")}`
    );
  }

  return lines.join("\n");
}
