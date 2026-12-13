import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  discoverOpenCodeLocations,
} from "./embedded-runtimes.js";
import { scanAccioWorkspaces } from "../ui/sessions/accio.js";
import { scanFactoryWorkspaces } from "../ui/sessions/factory.js";
import {
  isDriveOrFilesystemRoot,
  isNoiseProjectPath,
  readCodexSqliteProjects,
  resolveCanonicalGitProject,
  stripExtendedPathPrefix,
} from "./project-grouping.js";

const execFileAsync = promisify(execFile);

const PLATFORM = os.platform();

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

/**
 * Normalize a filesystem path for cross-engine equality comparisons.
 */
export function normalizeProjectPathKey(targetPath) {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  let resolved = raw;
  try {
    resolved = existsSync(raw) ? realpathSync.native?.(raw) || realpathSync(raw) : path.resolve(raw);
  } catch {
    resolved = path.resolve(raw);
  }
  const clean = resolved.replaceAll("\\", "/").replace(/\/+$/, "");
  return PLATFORM === "win32" ? clean.toLowerCase() : clean;
}

/**
 * Convert a file:// URI (including percent-encoded Windows drive colons like file:///c%3A/...)
 * into a local filesystem path.
 */
export function decodeFileUriToPath(uriOrPath) {
  const raw = String(uriOrPath || "").trim();
  if (!raw) return "";
  if (!/^file:\/\//i.test(raw)) return raw;
  try {
    const normalized = raw.replace(/^(file:\/\/\/[a-z])%3A/i, "$1:");
    return fileURLToPath(normalized);
  } catch {
    try {
      const stripped = decodeURIComponent(raw.replace(/^file:\/\/\//i, ""));
      if (/^[a-z]:/i.test(stripped)) return stripped.replaceAll("/", path.sep);
      return `/${stripped}`;
    } catch {
      return "";
    }
  }
}

/**
 * Convert an absolute directory path into the percent-encoded file URI format
 * stored by Antigravity workspaceUris (e.g. file:///c%3A/Users/...).
 */
export function toAntigravityWorkspaceUri(dirPath) {
  const abs = path.resolve(String(dirPath || "").trim());
  const fwd = abs.replaceAll("\\", "/");
  if (/^[a-zA-Z]:/.test(fwd)) {
    const drive = fwd[0].toLowerCase();
    const rest = fwd
      .slice(2)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `file:///${drive}%3A${rest.startsWith("/") ? "" : "/"}${rest}`;
  }
  return pathToFileURL(abs).toString();
}

/**
 * Convert an absolute directory path into a standard file:// URI (lowercase drive on Windows).
 */
export function toStandardFileUri(dirPath) {
  const abs = path.resolve(String(dirPath || "").trim());
  const urlStr = pathToFileURL(abs).toString();
  return urlStr.replace(/^(file:\/\/\/)([A-Z]):/, (_, p, d) => `${p}${d.toLowerCase()}:`);
}

/**
 * Resolve lightweight Git repository metadata (gitRoot, branch, originUrl, computedName)
 * by inspecting .git metadata directly without spawning child processes.
 */
export function resolveGitWorkspaceInfo(dirPath) {
  if (!dirPath) return null;
  let cur;
  try {
    cur = path.resolve(dirPath);
    if (!existsSync(cur)) return null;
  } catch {
    return null;
  }

  let gitRoot = "";
  let gitDir = "";
  let probe = cur;
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(probe, ".git");
    if (existsSync(candidate)) {
      gitRoot = probe;
      try {
        const st = statSync(candidate);
        if (st.isDirectory()) {
          gitDir = candidate;
        } else if (st.isFile()) {
          const ptr = readFileSync(candidate, "utf8").match(/gitdir:\s*(.+)/i);
          if (ptr) {
            gitDir = path.resolve(probe, ptr[1].trim());
          }
        }
      } catch {}
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  if (!gitRoot) return null;

  let branchName = "";
  let gitOriginUrl = "";
  let computedName = path.basename(gitRoot);
  try {
    if (gitDir) {
      const headFile = path.join(gitDir, "HEAD");
      if (existsSync(headFile)) {
        const head = readFileSync(headFile, "utf8").trim();
        const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/);
        branchName = refMatch ? refMatch[1].trim() : head.slice(0, 12);
      }
      const cfgFile = path.join(gitDir, "config");
      if (existsSync(cfgFile)) {
        const cfg = readFileSync(cfgFile, "utf8");
        const originMatch = cfg.match(/\[remote\s+"origin"\][^\[]*?url\s*=\s*(.+)/i);
        if (originMatch) {
          gitOriginUrl = originMatch[1].trim();
          const slugMatch = gitOriginUrl.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
          if (slugMatch) computedName = slugMatch[1];
        }
      }
    }
  } catch {}

  return {
    gitRoot,
    gitRootUri: toStandardFileUri(gitRoot),
    branchName,
    gitOriginUrl,
    computedName,
  };
}

function safeStatDir(dirPath) {
  try {
    const st = statSync(dirPath);
    return st.isDirectory() ? st : null;
  } catch {
    return null;
  }
}

function resolveExistingDirectory(rawPath) {
  const raw = String(rawPath || "").trim();
  if (!raw) return "";
  try {
    const abs = path.resolve(raw);
    const st = safeStatDir(abs);
    if (!st) return "";
    return realpathSync.native?.(abs) || realpathSync(abs);
  } catch {
    return "";
  }
}

function resolveAppConfigBase(appName, { homeDir = os.homedir(), env = process.env } = {}) {
  if (PLATFORM === "win32") {
    return path.join(env.APPDATA || path.join(homeDir, "AppData", "Roaming"), appName);
  }
  if (PLATFORM === "darwin") {
    return path.join(homeDir, "Library", "Application Support", appName);
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), appName.toLowerCase());
}

function sqliteFileSig(dbPath) {
  try {
    const st = statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walSt = existsSync(walPath) ? statSync(walPath) : null;
    return `${st.mtimeMs}|${st.size}|${walSt ? `${walSt.mtimeMs}:${walSt.size}` : "0"}`;
  } catch {
    return "";
  }
}

const antigravityEntriesCache = new Map();
const antigravityWorkspaceMapCache = new Map();
const zcodeProjectIndexCache = new Map();

function readAntigravityProjectEntries(homeDir) {
  const dbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
  const rowsOut = [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync || !existsSync(dbPath)) return rowsOut;
  const sig = sqliteFileSig(dbPath);
  const hit = antigravityEntriesCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.rows;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT conversation_id, workspace_uris, last_modified_time FROM conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != '' AND workspace_uris != '[]' ORDER BY last_modified_time DESC LIMIT 1000"
      )
      .all();
    for (const row of rows) {
      let uris = [];
      try {
        uris = JSON.parse(String(row.workspace_uris || "[]"));
      } catch {}
      if (!Array.isArray(uris)) continue;
      const ts = Date.parse(String(row.last_modified_time || "")) || 0;
      for (const uri of uris) {
        const fsPath = decodeFileUriToPath(uri);
        if (fsPath) {
          rowsOut.push({
            conversationId: String(row.conversation_id || "").trim(),
            uri: String(uri),
            path: fsPath,
            updatedAtMs: ts,
          });
        }
      }
    }
    if (antigravityEntriesCache.size > 12) antigravityEntriesCache.clear();
    antigravityEntriesCache.set(dbPath, { sig, rows: rowsOut });
  } catch {
    // Ignore transient lock or missing schema.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return rowsOut;
}

/**
 * Read a map of Antigravity conversationId -> { cwd, projectName, workspaceUris } from conversation_summaries.db.
 */
export function readAntigravityWorkspaceMap(homeDir = os.homedir()) {
  const dbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
  if (!existsSync(dbPath)) return new Map();
  const sig = sqliteFileSig(dbPath);
  const hit = antigravityWorkspaceMapCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.map;

  const map = new Map();
  for (const item of readAntigravityProjectEntries(homeDir)) {
    if (!item.conversationId || map.has(item.conversationId)) continue;
    const cwd = resolveExistingDirectory(item.path) || item.path;
    map.set(item.conversationId, {
      cwd,
      projectName: cwd ? path.basename(cwd) : "",
      workspaceUris: [item.uri],
    });
  }
  if (antigravityWorkspaceMapCache.size > 12) antigravityWorkspaceMapCache.clear();
  antigravityWorkspaceMapCache.set(dbPath, { sig, map });
  return map;
}

/**
 * Read Antigravity 2.0 project definitions from ~/.gemini/config/projects/*.json,
 * supporting both plain folder resources (folderUri) and Git resources (gitFolder.folderUri).
 */
export function readAntigravityConfigProjects(homeDir = os.homedir()) {
  const projectsDir = path.join(homeDir, ".gemini", "config", "projects");
  if (!existsSync(projectsDir)) return [];
  const results = [];
  const seen = new Set();
  let files = [];
  try {
    files = readdirSync(projectsDir).filter((name) => name.toLowerCase().endsWith(".json"));
  } catch {
    return [];
  }

  for (const file of files) {
    const fullPath = path.join(projectsDir, file);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      const raw = JSON.parse(readFileSync(fullPath, "utf8"));
      if (!raw || typeof raw !== "object" || raw.sidecar) continue;
      const projectId = String(raw.id || "").trim();
      if (!projectId || projectId === "outside-of-project" || projectId === "default-cli-project") continue;
      const name = String(raw.name || "").trim();
      const resources = Array.isArray(raw.projectResources?.resources) ? raw.projectResources.resources : [];
      for (const res of resources) {
        if (!res || typeof res !== "object") continue;
        const rawUri = String(
          res.folderUri || res.gitFolder?.folderUri || res.path || res.gitFolder?.path || ""
        ).trim();
        if (!rawUri) continue;
        const decoded = decodeFileUriToPath(rawUri);
        if (!decoded) continue;
        const resolved = resolveExistingDirectory(decoded) || decoded;
        const dedupeKey = `${projectId}::${normalizeProjectPathKey(resolved)}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        results.push({
          projectId,
          name: name || path.basename(resolved) || resolved,
          path: resolved,
          uri: rawUri,
          updatedAtMs: st.mtimeMs || 0,
        });
      }
    } catch {
      continue;
    }
  }

  results.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return results;
}

/**
 * Resolve the Antigravity 2.0 projectId registered for a local directory path, or "" if none matches.
 */
export function resolveAntigravityProjectId(dirPath, homeDir = os.homedir()) {
  const targetKey = normalizeProjectPathKey(dirPath);
  if (!targetKey) return "";
  for (const item of readAntigravityConfigProjects(homeDir)) {
    if (normalizeProjectPathKey(item.path) === targetKey) {
      return item.projectId;
    }
  }
  return "";
}

/**
 * Read ZCode session workspace/project mappings from tasks-index.sqlite (read-only).
 */
export function readZCodeProjectIndexMap(homeDir = os.homedir()) {
  const map = new Map();
  const dbPath = path.join(homeDir, ".zcode", "v2", "tasks-index.sqlite");
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync || !existsSync(dbPath)) return map;
  const sig = sqliteFileSig(dbPath);
  const hit = zcodeProjectIndexCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.map;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT task_id, workspace_path, root_path, title, updated_at FROM tasks WHERE deleted = 0 ORDER BY updated_at DESC LIMIT 600"
      )
      .all();
    for (const row of rows) {
      const sid = String(row.task_id || "").trim();
      if (!sid) continue;
      const ws = String(row.workspace_path || row.root_path || "").trim();
      if (!ws || /[\\/]draft-[a-f0-9-]+$/i.test(ws)) continue;
      map.set(sid, {
        cwd: ws,
        title: String(row.title || "").trim(),
        updatedAtMs: Number(row.updated_at) || 0,
      });
    }
    if (zcodeProjectIndexCache.size > 12) zcodeProjectIndexCache.clear();
    zcodeProjectIndexCache.set(dbPath, { sig, map });
  } catch {
    // Optional ZCode index.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return map;
}

function readCodexProjectEntries(homeDir) {
  const entries = [];
  for (const item of readCodexSqliteProjects(homeDir)) {
    entries.push(item);
  }
  const statePath = path.join(homeDir, ".codex", ".codex-global-state.json");
  if (existsSync(statePath)) {
    try {
      const raw = JSON.parse(readFileSync(statePath, "utf8"));
      const localProjects = raw["local-projects"];
      if (localProjects && typeof localProjects === "object") {
        for (const item of Object.values(localProjects)) {
          const roots = Array.isArray(item?.rootPaths) ? item.rootPaths : [];
          const ts = Number(item?.updatedAt || item?.createdAt || 0);
          for (const rootPath of roots) {
            if (typeof rootPath === "string" && rootPath.trim()) {
              entries.push({ path: rootPath.trim(), updatedAtMs: ts, isSession: false });
            }
          }
        }
      }
      for (const listKey of ["electron-saved-workspace-roots", "active-workspace-roots"]) {
        if (Array.isArray(raw[listKey])) {
          for (const p of raw[listKey]) {
            if (typeof p === "string" && p.trim()) {
              entries.push({ path: p.trim(), updatedAtMs: 0, isSession: false });
            }
          }
        }
      }
    } catch {}
  }

  const configPath = path.join(homeDir, ".codex", "config.toml");
  if (existsSync(configPath)) {
    try {
      const text = readFileSync(configPath, "utf8");
      for (const match of text.matchAll(/^\[projects\.(?:"([^"]+)"|'([^']+)')\]/gm)) {
        const p = (match[1] || match[2] || "").replace(/\\\\/g, "\\").trim();
        if (p) entries.push({ path: p, updatedAtMs: 0, isSession: false });
      }
    } catch {}
  }
  return entries;
}

function readClaudeProjectEntries(homeDir) {
  const entries = [];
  const claudeJson = path.join(homeDir, ".claude.json");
  if (existsSync(claudeJson)) {
    try {
      const raw = JSON.parse(readFileSync(claudeJson, "utf8"));
      if (raw?.projects && typeof raw.projects === "object") {
        for (const p of Object.keys(raw.projects)) {
          if (p.trim()) entries.push({ path: p.trim(), updatedAtMs: 0, isSession: false });
        }
      }
    } catch {}
  }

  const projectsDir = path.join(homeDir, ".claude", "projects");
  if (existsSync(projectsDir)) {
    try {
      for (const projDirName of readdirSync(projectsDir)) {
        const fullProj = path.join(projectsDir, projDirName);
        if (!safeStatDir(fullProj)) continue;
        const jsonlFiles = readdirSync(fullProj)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => {
            const fullFile = path.join(fullProj, f);
            try {
              return { fullFile, mtimeMs: statSync(fullFile).mtimeMs };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 3);
        for (const { fullFile, mtimeMs } of jsonlFiles) {
          let fd = -1;
          try {
            fd = openSync(fullFile, "r");
            const buf = Buffer.alloc(4096);
            const n = readSync(fd, buf, 0, buf.length, 0);
            const firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0];
            if (!firstLine) continue;
            const parsed = JSON.parse(firstLine);
            if (parsed?.cwd) {
              entries.push({ path: String(parsed.cwd), updatedAtMs: mtimeMs, isSession: true });
            }
          } catch {} finally {
            if (fd >= 0) {
              try { closeSync(fd); } catch {}
            }
          }
        }
      }
    } catch {}
  }
  return entries;
}

function readDshProjectEntries(homeDir) {
  const entries = [];
  const wsPath = path.join(homeDir, ".dsh", "storages", "workspace.json");
  if (existsSync(wsPath)) {
    try {
      const data = JSON.parse(readFileSync(wsPath, "utf8"));
      const workspaces = data?.tables?.workspaces;
      if (workspaces && typeof workspaces === "object") {
        for (const ws of Object.values(workspaces)) {
          if (!ws?.path) continue;
          const sids = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
          entries.push({
            path: String(ws.path),
            updatedAtMs: 0,
            isSession: false,
            sessionCountHint: sids.length,
          });
        }
      }
    } catch {}
  }
  return entries;
}

function readWorkBuddyProjectEntries(homeDir) {
  const entries = [];
  const dbPath = path.join(homeDir, ".workbuddy", "workbuddy.db");
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync || !existsSync(dbPath)) return entries;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    for (const row of db.prepare("SELECT path, last_opened_at FROM workspaces ORDER BY last_opened_at DESC LIMIT 100").all()) {
      if (row.path) {
        entries.push({ path: String(row.path), updatedAtMs: Number(row.last_opened_at) || 0, isSession: false });
      }
    }
    for (const row of db
      .prepare("SELECT cwd, updated_at FROM sessions WHERE deleted_at IS NULL AND cwd != '' ORDER BY updated_at DESC LIMIT 100")
      .all()) {
      if (row.cwd) {
        entries.push({ path: String(row.cwd), updatedAtMs: Number(row.updated_at) || 0, isSession: true });
      }
    }
  } catch {
    // Ignore optional schema mismatch.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return entries;
}

function readOpenCodeProjectEntries(homeDir, env = process.env) {
  const entries = [];
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  const sqlite = getSqliteSync();

  for (const loc of locations) {
    if (loc.hasDb && loc.dbPath && existsSync(loc.dbPath) && sqlite?.DatabaseSync) {
      let db = null;
      try {
        db = new sqlite.DatabaseSync(loc.dbPath, { readOnly: true });
        try {
          const sRows = db
            .prepare(
              `SELECT s.directory, s.path, s.time_updated, s.time_created, p.worktree AS project_worktree
               FROM session s
               LEFT JOIN project p ON p.id = s.project_id
               WHERE s.time_archived IS NULL OR s.time_archived = 0`
            )
            .all();
          for (const row of sRows) {
            const p = String(row.directory || row.project_worktree || row.path || "").trim();
            if (!p || p === "/" || p === "global") continue;
            entries.push({
              path: p,
              updatedAtMs: Number(row.time_updated || row.time_created || 0),
              isSession: true,
            });
          }
        } catch {
          try {
            const sRows = db
              .prepare(
                `SELECT directory, path, time_updated, time_created
                 FROM session
                 WHERE time_archived IS NULL OR time_archived = 0`
              )
              .all();
            for (const row of sRows) {
              const p = String(row.directory || row.path || "").trim();
              if (!p || p === "/" || p === "global") continue;
              entries.push({
                path: p,
                updatedAtMs: Number(row.time_updated || row.time_created || 0),
                isSession: true,
              });
            }
          } catch {}
        }
        try {
          const pRows = db
            .prepare("SELECT worktree, time_updated, time_created FROM project WHERE worktree IS NOT NULL")
            .all();
          for (const row of pRows) {
            const p = String(row.worktree || "").trim();
            if (!p || p === "/" || p === "global") continue;
            entries.push({
              path: p,
              updatedAtMs: Number(row.time_updated || row.time_created || 0),
              isSession: false,
            });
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

    const sessRoot = loc.storageDir ? path.join(loc.storageDir, "session") : "";
    if (sessRoot && existsSync(sessRoot)) {
      try {
        for (const projSlug of readdirSync(sessRoot)) {
          const projDir = path.join(sessRoot, projSlug);
          if (!safeStatDir(projDir)) continue;
          for (const f of readdirSync(projDir)) {
            if (!f.endsWith(".json")) continue;
            try {
              const data = JSON.parse(readFileSync(path.join(projDir, f), "utf8"));
              if (data?.directory) {
                entries.push({
                  path: String(data.directory),
                  updatedAtMs: Number(data.time?.updated || data.time?.created || 0),
                  isSession: true,
                });
              }
            } catch {}
          }
        }
      } catch {}
    }
  }
  return entries;
}

function readGeminiProjectEntries(homeDir) {
  const entries = [];
  const tmpRoot = path.join(homeDir, ".gemini", "tmp");
  if (!existsSync(tmpRoot)) return entries;
  try {
    for (const sub of readdirSync(tmpRoot)) {
      const subDir = path.join(tmpRoot, sub);
      if (!safeStatDir(subDir)) continue;
      const rootFile = path.join(subDir, ".project_root");
      if (existsSync(rootFile)) {
        try {
          const p = readFileSync(rootFile, "utf8").trim();
          const st = statSync(rootFile);
          if (p) entries.push({ path: p, updatedAtMs: st.mtimeMs, isSession: false });
        } catch {}
      }
    }
  } catch {}
  return entries;
}

function readIdeWorkspaceStorageEntries(appName, { homeDir = os.homedir(), env = process.env } = {}) {
  const entries = [];
  const baseDir = resolveAppConfigBase(appName, { homeDir, env });
  const wsStorage = path.join(baseDir, "User", "workspaceStorage");
  if (existsSync(wsStorage)) {
    try {
      for (const id of readdirSync(wsStorage)) {
        const wf = path.join(wsStorage, id, "workspace.json");
        if (!existsSync(wf)) continue;
        try {
          const st = statSync(wf);
          const obj = JSON.parse(readFileSync(wf, "utf8"));
          const rawUri = obj?.folder || obj?.workspace || "";
          const decoded = decodeFileUriToPath(rawUri);
          if (decoded) {
            entries.push({ path: decoded, updatedAtMs: st.mtimeMs, isSession: false });
          }
        } catch {}
      }
    } catch {}
  }

  const globalStorageFile = path.join(baseDir, "User", "globalStorage", "storage.json");
  if (existsSync(globalStorageFile)) {
    try {
      const st = statSync(globalStorageFile);
      const raw = JSON.parse(readFileSync(globalStorageFile, "utf8"));
      const uriSet = new Set();
      const profileWorkspaces = raw?.profileAssociations?.workspaces;
      if (profileWorkspaces && typeof profileWorkspaces === "object") {
        for (const uri of Object.keys(profileWorkspaces)) {
          if (uri) uriSet.add(uri);
        }
      }
      if (Array.isArray(raw?.openedPathsList?.entries)) {
        for (const item of raw.openedPathsList.entries) {
          const uri = item?.folderUri || item?.workspace?.configPath || "";
          if (uri) uriSet.add(uri);
        }
      }
      if (Array.isArray(raw?.backupWorkspaces?.folders)) {
        for (const item of raw.backupWorkspaces.folders) {
          if (item?.folderUri) uriSet.add(item.folderUri);
        }
      }
      for (const uri of uriSet) {
        const decoded = decodeFileUriToPath(uri);
        if (decoded) {
          entries.push({ path: decoded, updatedAtMs: st.mtimeMs, isSession: false });
        }
      }
    } catch {}
  }
  return entries;
}

function resolveRegistryFilePath({ registryDir = "", env = process.env, homeDir = os.homedir() } = {}) {
  const explicitDir = String(registryDir || env?.LOCAL_MCP_ARTIFACT_DIR || "").trim();
  const baseDir = explicitDir || path.join(homeDir, ".local-mcp");
  return path.join(baseDir, "projects-registry.json");
}

export function readLocalMcpProjectRegistry(options = {}) {
  const filePath = resolveRegistryFilePath(options);
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const items = raw?.projects && typeof raw.projects === "object" ? Object.values(raw.projects) : [];
    return items.filter((item) => item && typeof item.path === "string" && item.path.trim());
  } catch {
    return [];
  }
}

export function recordProjectInLocalRegistry(
  { name = "", path: projectPath = "", engines = [], gitInit = false } = {},
  options = {}
) {
  const resolved = resolveExistingDirectory(projectPath) || (projectPath ? path.resolve(projectPath) : "");
  if (!resolved) return null;
  const filePath = resolveRegistryFilePath(options);
  let doc = { version: 1, projects: {} };
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.projects && typeof parsed.projects === "object") {
        doc = { version: 1, projects: { ...parsed.projects } };
      }
    } catch (err) {
      try {
        copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`);
      } catch {}
      console.error(`[Projects] Failed to read registry at ${filePath}:`, err instanceof Error ? err.message : String(err));
    }
  }
  const key = normalizeProjectPathKey(resolved);
  const existing = doc.projects[key] || null;
  const nowIso = new Date().toISOString();
  const mergedEngines = Array.from(
    new Set([...(Array.isArray(existing?.engines) ? existing.engines : []), ...(Array.isArray(engines) ? engines : [])].filter(Boolean))
  ).sort();
  doc.projects[key] = {
    name: String(name || existing?.name || path.basename(resolved) || resolved),
    path: resolved,
    engines: mergedEngines,
    gitInit: Boolean(gitInit || existing?.gitInit),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  atomicWriteJsonFile(filePath, doc);
  return doc.projects[key];
}

/**
 * Discover and deduplicate workspace/project directories across all 10 engines and allowedRoots.
 */
export function discoverAgentProjects({
  homeDir = os.homedir(),
  env = process.env,
  allowedRoots = [],
  sessions = [],
  includeNonGitRootChildren = false,
  registryDir = "",
} = {}) {
  const byKey = new Map();
  const normalizedAllowedRoots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .map((r) => resolveExistingDirectory(r) || (r ? path.resolve(r) : ""))
    .filter(Boolean);

  const isInsideAllowed = (dirPath) => {
    if (normalizedAllowedRoots.length === 0) return true;
    const key = normalizeProjectPathKey(dirPath);
    return normalizedAllowedRoots.some((root) => {
      const rk = normalizeProjectPathKey(root);
      return key === rk || key.startsWith(`${rk}/`);
    });
  };

  const addRecord = (rawPath, { engine = "", source = "", updatedAtMs = 0, sessionCountDelta = 0 } = {}) => {
    const cleaned = stripExtendedPathPrefix(rawPath);
    if (!cleaned || isDriveOrFilesystemRoot(cleaned)) return;
    const isExplicit = source === "localmcp_registry" || source === "allowed_root_repo";

    const canon = resolveCanonicalGitProject(cleaned);
    const candidatePath = canon.isWorktree && canon.canonicalPath ? canon.canonicalPath : cleaned;
    const resolved = resolveExistingDirectory(candidatePath);
    if (!resolved) return;

    const isGitRepo = canon.isGitRepo || existsSync(path.join(resolved, ".git"));
    if (isNoiseProjectPath(resolved, { isGitRepo, isExplicitRegistry: isExplicit })) {
      return;
    }
    const key = normalizeProjectPathKey(resolved);
    if (!key) return;

    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        id: key,
        name: path.basename(resolved) || resolved,
        path: resolved,
        engines: new Set(),
        sources: new Set(),
        worktrees: new Map(),
        sessionCount: 0,
        lastActiveMs: 0,
        inAllowedRoots: isInsideAllowed(resolved),
      };
      byKey.set(key, rec);
    }
    if (engine) rec.engines.add(engine);
    if (source) rec.sources.add(source);
    if (canon.isWorktree && canon.worktreeName) {
      const wtResolved = resolveExistingDirectory(cleaned);
      if (wtResolved) {
        const wtKey = normalizeProjectPathKey(wtResolved);
        if (wtKey && !rec.worktrees.has(wtKey)) {
          rec.worktrees.set(wtKey, { name: canon.worktreeName, path: wtResolved });
        }
      }
    }
    if (sessionCountDelta > 0) rec.sessionCount += sessionCountDelta;
    if (updatedAtMs > rec.lastActiveMs) rec.lastActiveMs = updatedAtMs;
  };

  for (const item of readAntigravityProjectEntries(homeDir)) {
    addRecord(item.path, { engine: "antigravity", source: "antigravity_db", updatedAtMs: item.updatedAtMs, sessionCountDelta: 1 });
  }
  for (const item of readAntigravityConfigProjects(homeDir)) {
    addRecord(item.path, { engine: "antigravity", source: "antigravity_project_config", updatedAtMs: item.updatedAtMs });
  }
  for (const item of readCodexProjectEntries(homeDir)) {
    addRecord(item.path, { engine: "codex", source: "codex_state", updatedAtMs: item.updatedAtMs });
  }
  for (const item of readClaudeProjectEntries(homeDir)) {
    addRecord(item.path, {
      engine: "claude",
      source: item.isSession ? "claude_session" : "claude_json",
      updatedAtMs: item.updatedAtMs,
      sessionCountDelta: item.isSession ? 1 : 0,
    });
  }
  for (const item of readDshProjectEntries(homeDir)) {
    addRecord(item.path, {
      engine: "dsh",
      source: "dsh_workspace",
      updatedAtMs: item.updatedAtMs,
      sessionCountDelta: item.sessionCountHint || 0,
    });
  }
  for (const [sid, info] of readZCodeProjectIndexMap(homeDir).entries()) {
    if (sid) {
      addRecord(info.cwd, { engine: "zcode", source: "zcode_sqlite", updatedAtMs: info.updatedAtMs, sessionCountDelta: 1 });
    }
  }
  for (const item of readWorkBuddyProjectEntries(homeDir)) {
    addRecord(item.path, {
      engine: "workbuddy",
      source: "workbuddy_db",
      updatedAtMs: item.updatedAtMs,
      sessionCountDelta: item.isSession ? 1 : 0,
    });
  }
  for (const item of readOpenCodeProjectEntries(homeDir, env)) {
    addRecord(item.path, {
      engine: "opencode",
      source: "opencode_session",
      updatedAtMs: item.updatedAtMs,
      sessionCountDelta: item.isSession ? 1 : 0,
    });
  }
  for (const item of readGeminiProjectEntries(homeDir)) {
    addRecord(item.path, { engine: "gemini", source: "gemini_tmp", updatedAtMs: item.updatedAtMs });
  }
  for (const item of readIdeWorkspaceStorageEntries("Antigravity", { homeDir, env })) {
    addRecord(item.path, { engine: "antigravity", source: "antigravity_storage", updatedAtMs: item.updatedAtMs });
  }
  for (const item of readIdeWorkspaceStorageEntries("Cursor", { homeDir, env })) {
    addRecord(item.path, { engine: "cursor", source: "cursor_workspace", updatedAtMs: item.updatedAtMs });
  }
  for (const item of readIdeWorkspaceStorageEntries("Windsurf", { homeDir, env })) {
    addRecord(item.path, { engine: "windsurf", source: "windsurf_workspace", updatedAtMs: item.updatedAtMs });
  }
  for (const wsPath of scanAccioWorkspaces(homeDir)) {
    addRecord(wsPath, { engine: "accio", source: "accio_workspace", updatedAtMs: 0 });
  }
  for (const wsPath of scanFactoryWorkspaces(homeDir)) {
    addRecord(wsPath, { engine: "factory-droid", source: "factory_session_index", updatedAtMs: 0 });
  }
  const openClawDefaultWs = path.join(homeDir, ".openclaw", "workspace");
  if (existsSync(openClawDefaultWs)) {
    addRecord(openClawDefaultWs, { engine: "openclaw", source: "openclaw_workspace", updatedAtMs: 0 });
  }

  for (const regItem of readLocalMcpProjectRegistry({ registryDir, env, homeDir })) {
    const ts = Date.parse(regItem.updatedAt || regItem.createdAt || 0) || 0;
    addRecord(regItem.path, { source: "localmcp_registry", updatedAtMs: ts });
    for (const eng of Array.isArray(regItem.engines) ? regItem.engines : []) {
      addRecord(regItem.path, { engine: eng, source: "localmcp_registry", updatedAtMs: ts });
    }
  }

  const sessionByCwd = new Map();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const rawCwd = stripExtendedPathPrefix(s?.cwd || "");
    if (!rawCwd) continue;
    const cwdKey = PLATFORM === "win32" ? rawCwd.toLowerCase() : rawCwd;
    let agg = sessionByCwd.get(cwdKey);
    if (!agg) {
      agg = { cwd: rawCwd, engines: new Set(), count: 0, maxTs: 0 };
      sessionByCwd.set(cwdKey, agg);
    }
    if (s.engine) agg.engines.add(s.engine);
    agg.count += 1;
    const ts = Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0;
    if (ts > agg.maxTs) agg.maxTs = ts;
  }
  for (const agg of sessionByCwd.values()) {
    const engines = Array.from(agg.engines);
    if (engines.length <= 1) {
      addRecord(agg.cwd, {
        engine: engines[0] || "",
        source: "discovered_session",
        updatedAtMs: agg.maxTs,
        sessionCountDelta: agg.count,
      });
    } else {
      addRecord(agg.cwd, {
        engine: engines[0],
        source: "discovered_session",
        updatedAtMs: agg.maxTs,
        sessionCountDelta: agg.count,
      });
      for (let i = 1; i < engines.length; i += 1) {
        addRecord(agg.cwd, {
          engine: engines[i],
          source: "discovered_session",
          updatedAtMs: agg.maxTs,
          sessionCountDelta: 0,
        });
      }
    }
  }

  for (const root of normalizedAllowedRoots) {
    addRecord(root, { source: "allowed_root" });
    try {
      for (const child of readdirSync(root, { withFileTypes: true })) {
        if (!child.isDirectory() || child.name.startsWith(".") || child.name === "node_modules") continue;
        const childPath = path.join(root, child.name);
        if (includeNonGitRootChildren || existsSync(path.join(childPath, ".git"))) {
          addRecord(childPath, { source: "allowed_root_repo" });
        }
      }
    } catch {}
  }

  return Array.from(byKey.values())
    .map((rec) => {
      const git = resolveGitWorkspaceInfo(rec.path);
      return {
        name: rec.name,
        path: rec.path,
        engines: Array.from(rec.engines).sort(),
        sources: Array.from(rec.sources).sort(),
        sessionCount: rec.sessionCount,
        inAllowedRoots: rec.inAllowedRoots,
        ...(rec.worktrees.size > 0 ? { worktrees: Array.from(rec.worktrees.values()) } : {}),
        ...(git ? { branch: git.branchName, gitRoot: git.gitRoot, originUrl: git.gitOriginUrl || undefined } : {}),
        ...(rec.lastActiveMs ? { lastActiveAt: new Date(rec.lastActiveMs).toISOString() } : {}),
      };
    })
    .sort((a, b) => {
      if (a.inAllowedRoots !== b.inAllowedRoots) return a.inAllowedRoots ? -1 : 1;
      if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
      const ta = Date.parse(a.lastActiveAt || 0) || 0;
      const tb = Date.parse(b.lastActiveAt || 0) || 0;
      if (tb !== ta) return tb - ta;
      return a.name.localeCompare(b.name);
    });
}

/**
 * Resolve a user-provided project name or path into an allowed directory via resolveAllowedCwd.
 */
export async function resolveProjectTarget({
  project = "",
  cwd = "",
  homeDir = os.homedir(),
  env = process.env,
  allowedRoots = [],
  resolveAllowedCwd,
  sessions = [],
  registryDir = "",
} = {}) {
  const validateDir = async (candidate) => {
    if (typeof resolveAllowedCwd === "function") {
      return await resolveAllowedCwd(candidate);
    }
    return path.resolve(candidate);
  };

  const cleanProject = String(project || "").trim();
  const cleanCwd = String(cwd || "").trim();

  if (!cleanProject) {
    const resolvedCwd = await validateDir(cleanCwd || undefined);
    const git = resolveGitWorkspaceInfo(resolvedCwd);
    return {
      cwd: resolvedCwd,
      projectName: resolvedCwd ? path.basename(resolvedCwd) : "",
      git,
      matchedBy: cleanCwd ? "cwd" : "default",
    };
  }

  // 1. Explicit path input (contains separator, drive letter, or '.' relative prefix)
  const looksLikePath = /[\\/]/.test(cleanProject) || /^[a-zA-Z]:/.test(cleanProject) || cleanProject.startsWith(".");
  if (looksLikePath) {
    const resolved = await validateDir(cleanProject);
    const git = resolveGitWorkspaceInfo(resolved);
    return {
      cwd: resolved,
      projectName: path.basename(resolved) || resolved,
      git,
      matchedBy: "path",
    };
  }

  // 2. Short name matching: discovered projects + direct children under allowedRoots
  const queryLower = cleanProject.toLowerCase();
  const discovered = discoverAgentProjects({
    homeDir,
    env,
    allowedRoots,
    sessions,
    includeNonGitRootChildren: true,
    registryDir,
  });

  const exactInAllowed = discovered.filter((p) => p.inAllowedRoots && p.name.toLowerCase() === queryLower);
  const exactAny = discovered.filter((p) => p.name.toLowerCase() === queryLower);
  const partialInAllowed = discovered.filter(
    (p) => p.inAllowedRoots && (p.name.toLowerCase().includes(queryLower) || p.path.toLowerCase().endsWith(`/${queryLower}`))
  );

  const candidates = exactInAllowed.length > 0 ? exactInAllowed : exactAny.length > 0 ? exactAny : partialInAllowed;

  if (candidates.length === 0) {
    const allowedSample = discovered
      .filter((p) => p.inAllowedRoots)
      .slice(0, 8)
      .map((p) => p.name)
      .join(", ");
    throw new Error(
      `Project '${cleanProject}' was not found under allowed roots.${allowedSample ? ` Known projects: ${allowedSample}` : ""}`
    );
  }

  const chosen = candidates[0];
  const validatedPath = await validateDir(chosen.path);
  const git = resolveGitWorkspaceInfo(validatedPath);
  return {
    cwd: validatedPath,
    projectName: chosen.name || path.basename(validatedPath),
    git,
    matchedBy: exactInAllowed.length > 0 ? "exact_name" : exactAny.length > 0 ? "discovered_name" : "partial_name",
  };
}

function atomicWriteJsonFile(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

/**
 * Safely register a project directory in ~/.codex/.codex-global-state.json and ~/.codex/config.toml if present.
 */
export function ensureCodexProjectRegistered(projectDir, homeDir = os.homedir(), { env = process.env } = {}) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const rawCodexHome = String(env?.CODEX_HOME || "").trim();
  const codexDir = rawCodexHome
    ? rawCodexHome === "~"
      ? homeDir
      : rawCodexHome.startsWith("~/") || rawCodexHome.startsWith("~\\")
      ? path.join(homeDir, rawCodexHome.slice(2))
      : path.resolve(rawCodexHome)
    : path.join(homeDir, ".codex");
  const statePath = path.join(codexDir, ".codex-global-state.json");
  const configTomlPath = path.join(codexDir, "config.toml");
  const hasState = existsSync(statePath);
  const hasConfig = existsSync(configTomlPath);
  if (!hasState && !hasConfig) return { updated: false, reason: "state_missing" };

  const targetKey = normalizeProjectPathKey(resolved);
  let stateUpdated = false;
  let stateAlready = false;
  let existingId = "";

  if (hasState) {
    try {
      const raw = JSON.parse(readFileSync(statePath, "utf8"));
      if (raw && typeof raw === "object") {
        let dirty = false;
        const localProjects = raw["local-projects"] && typeof raw["local-projects"] === "object" ? raw["local-projects"] : {};
        for (const [id, entry] of Object.entries(localProjects)) {
          const roots = Array.isArray(entry?.rootPaths) ? entry.rootPaths : [];
          if (roots.some((r) => normalizeProjectPathKey(r) === targetKey)) {
            existingId = id;
            break;
          }
        }
        if (!existingId && raw["local-projects"] && typeof raw["local-projects"] === "object") {
          existingId = randomUUID();
          const now = Date.now();
          raw["local-projects"][existingId] = {
            id: existingId,
            name: path.basename(resolved),
            rootPaths: [resolved],
            createdAt: now,
            updatedAt: now,
          };
          if (Array.isArray(raw["project-order"]) && !raw["project-order"].includes(existingId)) {
            raw["project-order"].push(existingId);
          }
          dirty = true;
        }
        if (Array.isArray(raw["electron-saved-workspace-roots"])) {
          const hasRoot = raw["electron-saved-workspace-roots"].some((r) => normalizeProjectPathKey(r) === targetKey);
          if (!hasRoot) {
            raw["electron-saved-workspace-roots"].push(resolved);
            dirty = true;
          }
        }
        if (dirty) {
          atomicWriteJsonFile(statePath, raw);
          stateUpdated = true;
        } else if (existingId) {
          stateAlready = true;
        }
      }
    } catch {}
  }

  let configUpdated = false;
  let configAlready = false;
  if (hasConfig) {
    try {
      const text = readFileSync(configTomlPath, "utf8");
      const knownKeys = [];
      for (const match of text.matchAll(/^\[projects\.(?:"([^"]+)"|'([^']+)')\]/gm)) {
        const rawPath = (match[1] || match[2] || "").replace(/\\\\/g, "\\").trim();
        if (rawPath) knownKeys.push(normalizeProjectPathKey(rawPath));
      }
      if (knownKeys.includes(targetKey)) {
        configAlready = true;
      } else {
        const escaped = resolved.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const sep = text.length > 0 && !text.endsWith("\n") ? "\n\n" : text.length > 0 ? "\n" : "";
        const nextText = `${text}${sep}[projects."${escaped}"]\ntrust_level = "trusted"\n`;
        const tmp = `${configTomlPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
        writeFileSync(tmp, nextText, "utf8");
        renameSync(tmp, configTomlPath);
        configUpdated = true;
      }
    } catch {}
  }

  if (stateUpdated || configUpdated) {
    return {
      updated: true,
      stateUpdated,
      configUpdated,
      ...(existingId ? { projectId: existingId } : {}),
      path: resolved,
    };
  }
  if (stateAlready || configAlready) {
    return {
      updated: false,
      alreadyPresent: true,
      ...(existingId ? { projectId: existingId } : {}),
      path: resolved,
    };
  }
  return { updated: false, reason: "read_or_write_error" };
}

/**
 * Safely register a minimal project entry in ~/.claude.json if ~/.claude.json exists and lacks the path.
 */
export function ensureClaudeProjectRegistered(projectDir, homeDir = os.homedir()) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const cfgPath = path.join(homeDir, ".claude.json");
  if (!existsSync(cfgPath)) return { updated: false, reason: "config_missing" };
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (!raw || typeof raw !== "object") return { updated: false, reason: "invalid_config" };
    const projects = raw.projects && typeof raw.projects === "object" ? raw.projects : {};
    const targetKey = normalizeProjectPathKey(resolved);
    for (const existingPath of Object.keys(projects)) {
      if (normalizeProjectPathKey(existingPath) === targetKey) {
        return { updated: false, alreadyPresent: true, key: existingPath };
      }
    }
    const claudeKey = resolved.replaceAll("\\", "/");
    raw.projects = {
      ...projects,
      [claudeKey]: {
        allowedTools: [],
        mcpContextUris: [],
        mcpServers: {},
        hasTrustDialogAccepted: true,
      },
    };
    atomicWriteJsonFile(cfgPath, raw);
    return { updated: true, key: claudeKey };
  } catch {
    return { updated: false, reason: "read_or_write_error" };
  }
}

/**
 * Find an existing DSH workspaceId matching projectDir using normalized path comparisons.
 */
export function findMatchingDshWorkspaceId(projectDir, { dshHome = path.join(os.homedir(), ".dsh"), remoteWorkspaces = [] } = {}) {
  const targetKey = normalizeProjectPathKey(projectDir);
  if (!targetKey) return "";

  for (const ws of Array.isArray(remoteWorkspaces) ? remoteWorkspaces : []) {
    const wsPath = ws?.path || ws?.cwd || ws?.directory || "";
    const wsId = String(ws?.workspaceId || ws?.id || "").trim();
    if (wsId && wsPath && normalizeProjectPathKey(wsPath) === targetKey) {
      return wsId;
    }
  }

  const wsFile = path.join(dshHome, "storages", "workspace.json");
  if (existsSync(wsFile)) {
    try {
      const data = JSON.parse(readFileSync(wsFile, "utf8"));
      const workspaces = data?.tables?.workspaces;
      if (workspaces && typeof workspaces === "object") {
        for (const [id, ws] of Object.entries(workspaces)) {
          if (ws?.path && normalizeProjectPathKey(ws.path) === targetKey) {
            return id;
          }
        }
      }
    } catch {}
  }
  return "";
}

function isDriveRootPath(dirPath) {
  const abs = path.resolve(String(dirPath || "").trim());
  const parsedRoot = path.parse(abs).root;
  return Boolean(parsedRoot && abs.replace(/[\\/]+$/, "").toLowerCase() === parsedRoot.replace(/[\\/]+$/, "").toLowerCase());
}

/**
 * Pick a safe parent directory inside allowedRoots when creating a project from a short name.
 */
export function resolveDefaultCreateParent({
  homeDir = os.homedir(),
  allowedRoots = [],
  defaultCwd = "",
} = {}) {
  const normalizedRoots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .map((r) => resolveExistingDirectory(r) || (r ? path.resolve(r) : ""))
    .filter(Boolean);

  const isInsideRoots = (candidate) => {
    if (normalizedRoots.length === 0) return true;
    const ck = normalizeProjectPathKey(candidate);
    return normalizedRoots.some((root) => {
      const rk = normalizeProjectPathKey(root);
      return ck === rk || ck.startsWith(`${rk}/`);
    });
  };

  const preferredDevDirs = [
    path.join(homeDir, "Documents", "GitHub"),
    path.join(homeDir, "Documents", "github"),
    path.join(homeDir, "Projects"),
    path.join(homeDir, "projects"),
    path.join(homeDir, "workspace"),
    path.join(homeDir, "src"),
  ];

  for (const dir of preferredDevDirs) {
    if (safeStatDir(dir) && isInsideRoots(dir)) {
      return resolveExistingDirectory(dir) || path.resolve(dir);
    }
  }

  for (const root of normalizedRoots) {
    if (!isDriveRootPath(root) && safeStatDir(root)) {
      return resolveExistingDirectory(root) || root;
    }
  }

  const githubDefault = path.join(homeDir, "Documents", "GitHub");
  if (isInsideRoots(githubDefault) && safeStatDir(path.join(homeDir, "Documents"))) {
    return githubDefault;
  }

  const docsDefault = path.join(homeDir, "Documents");
  if (isInsideRoots(docsDefault) && safeStatDir(docsDefault)) {
    return resolveExistingDirectory(docsDefault) || docsDefault;
  }

  if (defaultCwd && !isDriveRootPath(defaultCwd) && isInsideRoots(defaultCwd)) {
    return path.resolve(defaultCwd);
  }

  throw new Error("No safe non-root parent directory found in allowed roots; pass an explicit parent_dir inside allowed roots.");
}

export function ensureDshProjectRegistered(projectDir, { homeDir = os.homedir() } = {}) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const dshHome = path.join(homeDir, ".dsh");
  const wsFile = path.join(dshHome, "storages", "workspace.json");
  if (!existsSync(dshHome) && !existsSync(wsFile)) {
    return { updated: false, reason: "dsh_missing" };
  }
  try {
    let data = {
      version: 2,
      global: {
        initialized: true,
        defaultWorkspaceId: "",
        workspaceIds: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      tables: {
        workspaces: {},
      },
    };
    if (existsSync(wsFile)) {
      const parsed = JSON.parse(readFileSync(wsFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        data = {
          version: Number(parsed.version) || 2,
          ...parsed,
          global: {
            initialized: true,
            workspaceIds: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
            ...(parsed.global && typeof parsed.global === "object" ? parsed.global : {}),
          },
          tables: {
            ...(parsed.tables && typeof parsed.tables === "object" ? parsed.tables : {}),
            workspaces: {
              ...(parsed.tables?.workspaces && typeof parsed.tables.workspaces === "object"
                ? parsed.tables.workspaces
                : {}),
            },
          },
        };
      }
    }
    const targetKey = normalizeProjectPathKey(resolved);
    for (const [id, ws] of Object.entries(data.tables.workspaces)) {
      if (ws?.path && normalizeProjectPathKey(ws.path) === targetKey) {
        return { updated: false, alreadyPresent: true, workspaceId: id, path: resolved };
      }
    }
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    data.tables.workspaces[id] = {
      path: resolved,
      title: path.basename(resolved) || resolved,
      sessionIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (!Array.isArray(data.global.workspaceIds)) data.global.workspaceIds = [];
    if (!data.global.workspaceIds.includes(id)) {
      data.global.workspaceIds.push(id);
    }
    atomicWriteJsonFile(wsFile, data);
    return { updated: true, workspaceId: id, path: resolved };
  } catch {
    return { updated: false, reason: "read_or_write_error" };
  }
}

export function ensureWorkBuddyProjectRegistered(projectDir, { homeDir = os.homedir() } = {}) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const dbPath = path.join(homeDir, ".workbuddy", "workbuddy.db");
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync || !existsSync(dbPath)) {
    return { updated: false, reason: existsSync(dbPath) ? "sqlite_unavailable" : "db_missing" };
  }
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { timeout: 3000 });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
    } catch {}
    const columns = db.prepare("PRAGMA table_info(workspaces)").all();
    const colNames = new Set(columns.map((c) => String(c.name || "")));
    if (!colNames.has("path")) {
      return { updated: false, reason: "unsupported_schema" };
    }
    const targetKey = normalizeProjectPathKey(resolved);
    const existingRows = db.prepare("SELECT path FROM workspaces").all();
    if (existingRows.some((r) => normalizeProjectPathKey(r?.path) === targetKey)) {
      return { updated: false, alreadyPresent: true, path: resolved };
    }

    const nowMs = Date.now();
    const insertCols = ["path"];
    const insertVals = [resolved];
    for (const col of columns) {
      const colName = String(col.name || "");
      if (colName === "path") continue;
      if (colName === "last_opened_at" || colName === "updated_at" || colName === "created_at") {
        insertCols.push(colName);
        insertVals.push(nowMs);
      } else if (colName === "name" || colName === "title") {
        insertCols.push(colName);
        insertVals.push(path.basename(resolved) || resolved);
      } else if (Number(col.notnull) === 1 && col.dflt_value === null) {
        const typeStr = String(col.type || "").toUpperCase();
        insertCols.push(colName);
        insertVals.push(typeStr.includes("INT") || typeStr.includes("REAL") || typeStr.includes("NUM") ? 0 : "");
      }
    }
    const placeholders = insertCols.map(() => "?").join(", ");
    db.prepare(`INSERT OR IGNORE INTO workspaces (${insertCols.join(", ")}) VALUES (${placeholders})`).run(...insertVals);
    return { updated: true, path: resolved };
  } catch (err) {
    return { updated: false, reason: err?.code || "sqlite_write_error", detail: err?.message || String(err) };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

export function ensureGeminiProjectRegistered(projectDir, { homeDir = os.homedir() } = {}) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const geminiHome = path.join(homeDir, ".gemini");
  if (!existsSync(geminiHome)) {
    return { updated: false, reason: "gemini_missing" };
  }
  try {
    const tmpRoot = path.join(geminiHome, "tmp");
    const targetKey = normalizeProjectPathKey(resolved);
    if (existsSync(tmpRoot)) {
      for (const sub of readdirSync(tmpRoot)) {
        const rootFile = path.join(tmpRoot, sub, ".project_root");
        if (!existsSync(rootFile)) continue;
        try {
          const existing = readFileSync(rootFile, "utf8").trim();
          if (normalizeProjectPathKey(existing) === targetKey) {
            return { updated: false, alreadyPresent: true, rootFile, path: resolved };
          }
        } catch {}
      }
    }
    const safeSlug = (path.basename(resolved) || "project")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "project";
    const hash8 = createHash("sha256").update(targetKey).digest("hex").slice(0, 8);
    const dirName = `${safeSlug}-${hash8}`;
    const rootFile = path.join(tmpRoot, dirName, ".project_root");
    mkdirSync(path.dirname(rootFile), { recursive: true });
    const tmpFile = `${rootFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmpFile, `${resolved}\n`, "utf8");
    renameSync(tmpFile, rootFile);
    return { updated: true, rootFile, path: resolved };
  } catch {
    return { updated: false, reason: "read_or_write_error" };
  }
}

export function ensureIdeStorageProjectRegistered(appName, projectDir, { homeDir = os.homedir(), env = process.env, createIfBaseExists = false } = {}) {
  const resolved = resolveExistingDirectory(projectDir) || (projectDir ? path.resolve(projectDir) : "");
  if (!resolved) return { updated: false, reason: "empty_path" };
  const baseDir = resolveAppConfigBase(appName, { homeDir, env });
  const storagePath = path.join(baseDir, "User", "globalStorage", "storage.json");
  const dotHome = path.join(homeDir, `.${appName.toLowerCase()}`);
  const hasStorage = existsSync(storagePath);
  if (!hasStorage && !(createIfBaseExists && (existsSync(baseDir) || existsSync(dotHome)))) {
    return { updated: false, reason: "storage_missing" };
  }
  try {
    let raw = {};
    if (hasStorage) {
      raw = JSON.parse(readFileSync(storagePath, "utf8"));
      if (!raw || typeof raw !== "object") raw = {};
    }
    const targetKey = normalizeProjectPathKey(resolved);
    const stdUri = toStandardFileUri(resolved);
    const agUri = toAntigravityWorkspaceUri(resolved);
    const preferredUri = appName === "Antigravity" ? agUri : stdUri;
    let dirty = false;

    if (!raw.profileAssociations || typeof raw.profileAssociations !== "object") {
      raw.profileAssociations = {};
    }
    if (!raw.profileAssociations.workspaces || typeof raw.profileAssociations.workspaces !== "object") {
      raw.profileAssociations.workspaces = {};
    }
    const existingProfileMatch = Object.keys(raw.profileAssociations.workspaces).some(
      (uri) => normalizeProjectPathKey(decodeFileUriToPath(uri)) === targetKey
    );
    if (!existingProfileMatch) {
      raw.profileAssociations.workspaces[preferredUri] = "__default__profile__";
      dirty = true;
    }

    if (Array.isArray(raw?.openedPathsList?.entries)) {
      const hasEntry = raw.openedPathsList.entries.some(
        (entry) => normalizeProjectPathKey(decodeFileUriToPath(entry?.folderUri || "")) === targetKey
      );
      if (!hasEntry) {
        raw.openedPathsList.entries.push({ folderUri: preferredUri });
        dirty = true;
      }
    }

    if (Array.isArray(raw?.backupWorkspaces?.folders)) {
      const hasFolder = raw.backupWorkspaces.folders.some(
        (entry) => normalizeProjectPathKey(decodeFileUriToPath(entry?.folderUri || "")) === targetKey
      );
      if (!hasFolder) {
        raw.backupWorkspaces.folders.push({ folderUri: preferredUri });
        dirty = true;
      }
    }

    if (dirty) {
      atomicWriteJsonFile(storagePath, raw);
      return { updated: true, storagePath, uri: preferredUri, path: resolved };
    }
    return { updated: false, alreadyPresent: true, storagePath, uri: preferredUri, path: resolved };
  } catch {
    return { updated: false, reason: "read_or_write_error" };
  }
}

export async function createOrRegisterAgentProject({
  action = "register",
  project = "",
  name = "",
  path: explicitPath = "",
  cwd = "",
  parent_dir = "",
  git_init,
  engines,
  homeDir = os.homedir(),
  env = process.env,
  allowedRoots = [],
  defaultCwd = "",
  resolveAllowedCwd,
  registryDir = "",
  providers = null,
} = {}) {
  const mode = String(action || "register").trim().toLowerCase();
  if (mode !== "create" && mode !== "register") {
    throw new Error(`Unsupported createOrRegisterAgentProject action '${action}'.`);
  }

  const rawInput = String(explicitPath || project || name || cwd || "").trim();
  if (!rawInput) {
    throw new Error("project, name, or path is required.");
  }

  const validateAllowed = async (candidate, mustExist) => {
    if (typeof resolveAllowedCwd === "function") {
      return await resolveAllowedCwd(candidate, { mustExist });
    }
    const resolved = path.resolve(candidate);
    if (mustExist && !safeStatDir(resolved)) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    return resolved;
  };

  let targetDir = "";
  let created = false;
  let gitInitialized = false;
  let gitInitError = "";

  if (mode === "register") {
    const lookedLikePath = /[\\/]/.test(rawInput) || /^[a-zA-Z]:/.test(rawInput) || rawInput.startsWith(".") || rawInput.startsWith("~");
    if (lookedLikePath) {
      targetDir = await validateAllowed(rawInput, true);
    } else {
      const matched = await resolveProjectTarget({
        project: rawInput,
        homeDir,
        env,
        allowedRoots,
        resolveAllowedCwd: (cand) => validateAllowed(cand, true),
      });
      targetDir = matched.cwd;
    }
  } else {
    const looksLikePath = /[\\/]/.test(rawInput) || /^[a-zA-Z]:/.test(rawInput) || rawInput.startsWith(".") || rawInput.startsWith("~");
    let candidatePath = "";
    if (looksLikePath) {
      candidatePath = await validateAllowed(rawInput, false);
    } else {
      if (rawInput === "." || rawInput === ".." || /[\\/]/.test(rawInput)) {
        throw new Error(`Invalid short project name '${rawInput}'.`);
      }
      const parentBase = String(parent_dir || "").trim()
        ? await validateAllowed(String(parent_dir).trim(), false)
        : resolveDefaultCreateParent({ homeDir, allowedRoots, defaultCwd });
      if (isDriveRootPath(parentBase)) {
        throw new Error(`Refusing to create project directly under drive root '${parentBase}'. Pass an explicit subdirectory.`);
      }
      candidatePath = await validateAllowed(path.join(parentBase, rawInput), false);
    }

    if (isDriveRootPath(candidatePath)) {
      throw new Error(`Refusing to use filesystem root '${candidatePath}' as a project directory.`);
    }

    const existedBefore = Boolean(safeStatDir(candidatePath));
    mkdirSync(candidatePath, { recursive: true });
    targetDir = resolveExistingDirectory(candidatePath) || candidatePath;
    created = !existedBefore;
  }

  const shouldGitInit = git_init !== undefined ? Boolean(git_init) : mode === "create";
  if (shouldGitInit && !existsSync(path.join(targetDir, ".git"))) {
    try {
      await execFileAsync("git", ["init"], {
        cwd: targetDir,
        timeout: 10000,
        windowsHide: true,
      });
      gitInitialized = true;
    } catch (err) {
      gitInitError = err?.message || String(err);
    }
  }

  const allTargetEngines = [
    "antigravity",
    "codex",
    "claude",
    "dsh",
    "workbuddy",
    "gemini",
    "cursor",
    "windsurf",
    "zcode",
    "opencode",
  ];
  const reqList = Array.isArray(engines)
    ? engines.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const wantsAll = reqList.length === 0 || reqList.includes("all");
  const normalizedRequested = wantsAll
    ? allTargetEngines
    : Array.from(
        new Set(
          reqList.map((item) => {
            if (item === "ag") return "antigravity";
            if (item === "codebuddy" || item === "cbc") return "workbuddy";
            return item;
          })
        )
      );

  const registeredEngines = [];
  const skippedEngines = [];
  const recordedEngineNames = [];

  for (const engine of normalizedRequested) {
    if (engine === "antigravity") {
      const agProvider = providers?.get?.("antigravity");
      if (typeof agProvider?.refreshProbe === "function") {
        await agProvider.refreshProbe().catch(() => {});
      }
      let rpcResult = null;
      if (typeof agProvider?.registerWorkspace === "function") {
        rpcResult = await agProvider.registerWorkspace(targetDir).catch(() => null);
      }
      const storageResult = ensureIdeStorageProjectRegistered("Antigravity", targetDir, { homeDir, env });
      if (rpcResult?.ok || storageResult.updated || storageResult.alreadyPresent) {
        recordedEngineNames.push("antigravity");
        registeredEngines.push({
          engine: "antigravity",
          updated: Boolean(rpcResult?.ok || storageResult.updated),
          alreadyPresent: Boolean(!rpcResult?.ok && storageResult.alreadyPresent),
          method: rpcResult?.ok ? (storageResult.updated ? "connectrpc+storage" : "connectrpc") : "storage_json",
        });
      } else if (!wantsAll) {
        skippedEngines.push({ engine: "antigravity", reason: "daemon_offline_and_storage_missing" });
      } else {
        skippedEngines.push({ engine: "antigravity", reason: "not_detected" });
      }
      continue;
    }

    if (engine === "codex") {
      const codexRes = ensureCodexProjectRegistered(targetDir, homeDir);
      if (codexRes.updated || codexRes.alreadyPresent) {
        recordedEngineNames.push("codex");
        registeredEngines.push({ engine: "codex", ...codexRes, method: "global_state+config_toml" });
      } else {
        skippedEngines.push({ engine: "codex", reason: codexRes.reason || "config_missing" });
      }
      continue;
    }

    if (engine === "claude") {
      const claudeRes = ensureClaudeProjectRegistered(targetDir, homeDir);
      if (claudeRes.updated || claudeRes.alreadyPresent) {
        recordedEngineNames.push("claude");
        registeredEngines.push({ engine: "claude", ...claudeRes, method: "claude_json" });
      } else {
        skippedEngines.push({ engine: "claude", reason: claudeRes.reason || "config_missing" });
      }
      continue;
    }

    if (engine === "dsh") {
      const dshProvider = providers?.get?.("dsh");
      let rpcResult = null;
      if (typeof dshProvider?.registerWorkspace === "function") {
        rpcResult = await dshProvider.registerWorkspace(targetDir).catch(() => null);
      }
      const diskRes = ensureDshProjectRegistered(targetDir, { homeDir });
      if (rpcResult?.ok || diskRes.updated || diskRes.alreadyPresent) {
        recordedEngineNames.push("dsh");
        registeredEngines.push({
          engine: "dsh",
          updated: Boolean(rpcResult?.updated || diskRes.updated),
          alreadyPresent: Boolean(!rpcResult?.updated && !diskRes.updated && (rpcResult?.alreadyPresent || diskRes.alreadyPresent)),
          workspaceId: rpcResult?.workspaceId || diskRes.workspaceId || "",
          method: rpcResult?.ok ? (diskRes.updated || diskRes.alreadyPresent ? "rpc+workspace_json" : "rpc") : "workspace_json",
        });
      } else {
        skippedEngines.push({ engine: "dsh", reason: diskRes.reason || "not_detected" });
      }
      continue;
    }

    if (engine === "workbuddy") {
      const wbRes = ensureWorkBuddyProjectRegistered(targetDir, { homeDir });
      if (wbRes.updated || wbRes.alreadyPresent) {
        recordedEngineNames.push("workbuddy");
        registeredEngines.push({ engine: "workbuddy", ...wbRes, method: "sqlite_workspaces" });
      } else {
        skippedEngines.push({ engine: "workbuddy", reason: wbRes.reason || "db_missing" });
      }
      continue;
    }

    if (engine === "gemini") {
      const gemRes = ensureGeminiProjectRegistered(targetDir, { homeDir });
      if (gemRes.updated || gemRes.alreadyPresent) {
        recordedEngineNames.push("gemini");
        registeredEngines.push({ engine: "gemini", ...gemRes, method: "gemini_project_root" });
      } else {
        skippedEngines.push({ engine: "gemini", reason: gemRes.reason || "gemini_missing" });
      }
      continue;
    }

    if (engine === "cursor" || engine === "windsurf") {
      const appName = engine === "cursor" ? "Cursor" : "Windsurf";
      const ideRes = ensureIdeStorageProjectRegistered(appName, targetDir, {
        homeDir,
        env,
        createIfBaseExists: true,
      });
      if (ideRes.updated || ideRes.alreadyPresent) {
        recordedEngineNames.push(engine);
        registeredEngines.push({ engine, ...ideRes, method: "storage_json" });
      } else {
        skippedEngines.push({ engine, reason: ideRes.reason || "config_missing" });
      }
      continue;
    }

    if (engine === "zcode" || engine === "opencode") {
      const opencodeLocs = engine === "opencode" ? discoverOpenCodeLocations({ home: homeDir, env }) : [];
      const existsEngineDir =
        engine === "zcode"
          ? existsSync(path.join(homeDir, ".zcode"))
          : opencodeLocs.some(
              (loc) =>
                loc.hasDataDir ||
                (loc.opencodeConfigDir && existsSync(loc.opencodeConfigDir)) ||
                loc.configPaths.length > 0 ||
                Boolean(loc.bundledBin)
            ) || Boolean(providers?.get?.("opencode")?.probe?.()?.installed);
      if (existsEngineDir || !wantsAll) {
        recordedEngineNames.push(engine);
        registeredEngines.push({ engine, updated: true, method: "localmcp_registry" });
      } else {
        skippedEngines.push({ engine, reason: "config_missing" });
      }
      continue;
    }

    skippedEngines.push({ engine, reason: "unsupported_engine" });
  }

  recordProjectInLocalRegistry(
    {
      name: path.basename(targetDir) || targetDir,
      path: targetDir,
      engines: recordedEngineNames,
      gitInit: gitInitialized || existsSync(path.join(targetDir, ".git")),
    },
    { registryDir, env, homeDir }
  );

  const discovered = discoverAgentProjects({
    homeDir,
    env,
    allowedRoots,
    includeNonGitRootChildren: true,
    registryDir,
  });
  const targetKey = normalizeProjectPathKey(targetDir);
  const projectSummary = discovered.find((p) => normalizeProjectPathKey(p.path) === targetKey) || {
    name: path.basename(targetDir) || targetDir,
    path: targetDir,
    engines: recordedEngineNames.sort(),
    sources: ["localmcp_registry"],
    sessionCount: 0,
    inAllowedRoots: true,
  };

  return {
    ok: true,
    action: mode,
    created,
    gitInitialized,
    ...(gitInitError ? { gitInitError } : {}),
    project: projectSummary,
    registeredEngines,
    skippedEngines,
  };
}
