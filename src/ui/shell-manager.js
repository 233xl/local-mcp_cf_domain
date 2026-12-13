import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

const MAX_SHELLS = 6;
const MAX_BUFFER_BYTES = 256 * 1024;
const OUTPUT_EMIT_DEBOUNCE_MS = 35;
const COMMON_COMMANDS = [
  "bash", "cat", "cd", "clear", "cp", "curl", "dir", "docker", "echo",
  "exit", "find", "git", "grep", "ls", "mkdir", "mv", "node", "npm",
  "npx", "powershell", "pwsh", "pwd", "python", "rg", "rm",
];

function pickPosixShell() {
  for (const cand of ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"]) {
    if (existsSync(cand)) return cand;
  }
  return "/bin/sh";
}

function killChildProcessesWindows(parentPid) {
  if (!parentPid || process.platform !== "win32") return;
  const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(parentPid)}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    const child = execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 4000 },
      () => {}
    );
    child.unref?.();
  } catch {}
}

function killProcessTree(proc) {
  if (!proc) return;
  try { proc.stdin?.end?.(); } catch {}
  try { proc.stdout?.destroy?.(); } catch {}
  try { proc.stderr?.destroy?.(); } catch {}
  if (!proc.pid) return;
  try {
    if (process.platform === "win32") {
      const child = execFile(
        "taskkill",
        ["/PID", String(proc.pid), "/T", "/F"],
        { windowsHide: true, timeout: 4000 },
        () => {}
      );
      child.unref?.();
      try { proc.kill("SIGTERM"); } catch {}
    } else {
      proc.kill("SIGTERM");
      setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        } catch {}
      }, 600).unref?.();
    }
  } catch {}
  try { proc.unref?.(); } catch {}
}

export function createShellManager({ config }) {
  const shells = new Map();
  const events = new EventEmitter();

  function serializeShell(entry) {
    return {
      id: entry.id,
      title: entry.title,
      cwd: entry.cwd,
      shellName: entry.shellName,
      pid: entry.pid || 0,
      status: entry.status,
      exitCode: entry.exitCode,
      createdAt: entry.createdAt,
      lastActivityAt: entry.lastActivityAt,
      latestSeq: entry.nextSeq - 1,
      bufferBytes: entry.bufferBytes,
    };
  }

  function scheduleEmit(entry, type = "output") {
    if (type !== "output") {
      if (entry.emitTimer) {
        clearTimeout(entry.emitTimer);
        entry.emitTimer = null;
      }
      events.emit("change", {
        type: type === "exit" ? "shell_exit" : "shell_state",
        shellId: entry.id,
        seq: entry.nextSeq - 1,
        status: entry.status,
        exitCode: entry.exitCode,
      });
      return;
    }
    if (entry.emitTimer) return;
    entry.emitTimer = setTimeout(() => {
      entry.emitTimer = null;
      events.emit("change", {
        type: "shell_output",
        shellId: entry.id,
        seq: entry.nextSeq - 1,
        status: entry.status,
      });
    }, OUTPUT_EMIT_DEBOUNCE_MS);
    entry.emitTimer.unref?.();
  }

  function appendChunk(entry, stream, rawText) {
    const text = String(rawText ?? "").replace(/\r\n/g, "\n");
    if (!text) return;
    const bytes = Buffer.byteLength(text, "utf8");
    const chunk = {
      seq: entry.nextSeq++,
      stream,
      data: text,
      bytes,
      ts: Date.now(),
    };
    entry.chunks.push(chunk);
    entry.bufferBytes += bytes;
    entry.lastActivityAt = new Date().toISOString();

    while (entry.bufferBytes > MAX_BUFFER_BYTES && entry.chunks.length > 1) {
      const dropped = entry.chunks.shift();
      entry.bufferBytes = Math.max(0, entry.bufferBytes - (dropped?.bytes || 0));
    }
    scheduleEmit(entry, "output");
  }

  function assertShellEnabled() {
    const caps = config.getCapabilities();
    if (!caps.shell) {
      throw new Error("Shell execution is disabled in LocalMCP permissions.");
    }
  }

  async function openShell({ cwd = "", title = "" } = {}) {
    assertShellEnabled();
    const fallbackRoot = config.state.allowedRoots?.[0] || process.cwd();
    const resolvedCwd = await config.resolveAllowedPath(cwd || fallbackRoot, {
      mustExist: true,
      accessMode: "read",
    });

    if (shells.size >= MAX_SHELLS) {
      for (const [oldId, oldEntry] of shells.entries()) {
        if (oldEntry.status === "exited") {
          shells.delete(oldId);
          if (shells.size < MAX_SHELLS) break;
        }
      }
    }
    if (shells.size >= MAX_SHELLS) {
      throw new Error(`Maximum ${MAX_SHELLS} persistent shells reached. Close an existing shell first.`);
    }

    const isWin = process.platform === "win32";
    const bin = isWin ? "powershell.exe" : pickPosixShell();
    const args = isWin
      ? ["-NoLogo", "-NoProfile", "-Command", "-"]
      : bin.endsWith("bash")
      ? ["--norc", "--noprofile"]
      : [];

    const env = {
      ...process.env,
      TERM: "xterm-256color",
      FORCE_COLOR: "1",
      PAGER: "cat",
    };

    const proc = spawn(bin, args, {
      cwd: resolvedCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const id = randomUUID().slice(0, 12);
    const nowIso = new Date().toISOString();
    const entry = {
      id,
      title: String(title || path.basename(resolvedCwd) || "Shell").trim().slice(0, 48),
      cwd: resolvedCwd,
      shellName: isWin ? "PowerShell" : path.basename(bin),
      pid: proc.pid || 0,
      status: "running",
      exitCode: null,
      createdAt: nowIso,
      lastActivityAt: nowIso,
      proc,
      chunks: [],
      bufferBytes: 0,
      nextSeq: 1,
      emitTimer: null,
    };

    shells.set(id, entry);

    appendChunk(entry, "meta", `[${entry.shellName}] ${resolvedCwd}\n`);

    if (isWin) {
      try {
        proc.stdin.write(
          "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);" +
            "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);" +
            "$OutputEncoding=[System.Text.UTF8Encoding]::new($false)\n"
        );
      } catch {}
    }

    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");

    proc.stdout?.on("data", (chunk) => appendChunk(entry, "stdout", chunk));
    proc.stderr?.on("data", (chunk) => appendChunk(entry, "stderr", chunk));
    proc.on("error", (err) => {
      entry.status = "exited";
      entry.exitCode = -1;
      appendChunk(entry, "stderr", `\n[shell error] ${err.message}\n`);
      scheduleEmit(entry, "exit");
    });
    proc.on("close", (code) => {
      entry.status = "exited";
      entry.exitCode = code ?? 0;
      appendChunk(entry, "meta", `\n[process exited with code ${entry.exitCode}]\n`);
      scheduleEmit(entry, "exit");
    });

    scheduleEmit(entry, "state");
    return serializeShell(entry);
  }

  function listShells() {
    return Array.from(shells.values()).map(serializeShell);
  }

  function readOutput(shellId, sinceSeq = 0) {
    const entry = shells.get(String(shellId || ""));
    if (!entry) throw new Error("Shell session not found.");
    const cursor = Number.isFinite(Number(sinceSeq)) ? Math.max(0, Math.floor(Number(sinceSeq))) : 0;
    const firstSeq = entry.chunks.length > 0 ? entry.chunks[0].seq : entry.nextSeq;
    const chunks = entry.chunks
      .filter((c) => c.seq > cursor)
      .map((c) => ({ seq: c.seq, stream: c.stream, data: c.data, ts: c.ts }));
    return {
      shell: serializeShell(entry),
      chunks,
      latestSeq: entry.nextSeq - 1,
      truncated: cursor > 0 && cursor + 1 < firstSeq,
    };
  }

  function sendInput(shellId, data, { echo = true, signal = "" } = {}) {
    assertShellEnabled();
    const entry = shells.get(String(shellId || ""));
    if (!entry) throw new Error("Shell session not found.");
    if (entry.status !== "running" || !entry.proc?.stdin?.writable) {
      throw new Error("Shell process is no longer running.");
    }
    const sig = String(signal || "").trim().toLowerCase();
    if (sig === "eof") {
      appendChunk(entry, "meta", "^D\n");
      try { entry.proc.stdin.end(); } catch {}
      entry.lastActivityAt = new Date().toISOString();
      return serializeShell(entry);
    }
    const text = String(data ?? "");
    const payload = text.endsWith("\n") ? text : `${text}\n`;
    if (echo && text.trim()) {
      appendChunk(entry, "input", `$ ${text.replace(/\r?\n$/, "")}\n`);
    }
    entry.proc.stdin.write(payload);
    entry.lastActivityAt = new Date().toISOString();
    return serializeShell(entry);
  }

  function findTokenAtCursor(line, cursorPos) {
    const before = line.slice(0, cursorPos);
    let replaceStart = 0;
    let quote = "";
    let escaped = false;
    for (let i = 0; i < before.length; i += 1) {
      const ch = before[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote !== "'" && process.platform !== "win32") {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        replaceStart = i + 1;
      }
    }
    const rawToken = before.slice(replaceStart);
    let quoteChar = "";
    let unquoted = rawToken;
    if (rawToken.startsWith('"') || rawToken.startsWith("'")) {
      quoteChar = rawToken[0];
      unquoted = rawToken.slice(1);
    }
    const isFirstToken = before.slice(0, replaceStart).trim().length === 0;
    return { replaceStart, replaceEnd: cursorPos, rawToken, quoteChar, unquoted, isFirstToken };
  }

  function computeCommonPrefix(items) {
    if (!items.length) return "";
    let prefix = items[0];
    for (let i = 1; i < items.length; i += 1) {
      const item = items[i];
      let j = 0;
      const maxLen = Math.min(prefix.length, item.length);
      while (j < maxLen && prefix[j] === item[j]) j += 1;
      prefix = prefix.slice(0, j);
      if (!prefix) break;
    }
    return prefix;
  }

  async function completeInput(shellId, line = "", cursor = undefined) {
    assertShellEnabled();
    const entry = shells.get(String(shellId || ""));
    if (!entry) throw new Error("Shell session not found.");
    const text = String(line ?? "");
    const pos = Math.max(0, Math.min(text.length, Number.isFinite(Number(cursor)) ? Math.floor(Number(cursor)) : text.length));
    const { replaceStart, replaceEnd, rawToken, quoteChar, unquoted, isFirstToken } = findTokenAtCursor(text, pos);

    const lastFwd = unquoted.lastIndexOf("/");
    const lastBck = process.platform === "win32" ? unquoted.lastIndexOf("\\") : -1;
    const splitIdx = Math.max(lastFwd, lastBck);
    const dirPart = splitIdx >= 0 ? unquoted.slice(0, splitIdx + 1) : "";
    const namePart = splitIdx >= 0 ? unquoted.slice(splitIdx + 1) : unquoted;
    const sep = splitIdx >= 0 ? unquoted[splitIdx] : process.platform === "win32" && unquoted.includes("\\") ? "\\" : "/";

    const matches = [];
    const seenTexts = new Set();
    const addMatch = (candidateText, label, isDir) => {
      if (seenTexts.has(candidateText)) return;
      seenTexts.add(candidateText);
      matches.push({ text: candidateText, label, isDir });
    };

    try {
      const dirTarget = dirPart ? path.resolve(entry.cwd, dirPart) : entry.cwd;
      const resolvedDir = await config.resolveAllowedPath(dirTarget, {
        mustExist: true,
        accessMode: "read",
      });
      const dirents = await readdir(resolvedDir, { withFileTypes: true });
      const lowerPrefix = namePart.toLowerCase();
      const showDot = namePart.startsWith(".");
      let matchedEntries = dirents.filter((d) => {
        if (!showDot && d.name.startsWith(".")) return false;
        return process.platform === "win32"
          ? d.name.toLowerCase().startsWith(lowerPrefix)
          : d.name.startsWith(namePart);
      });
      if (matchedEntries.length === 0 && process.platform !== "win32" && namePart) {
        matchedEntries = dirents.filter((d) => (showDot || !d.name.startsWith(".")) && d.name.toLowerCase().startsWith(lowerPrefix));
      }
      matchedEntries.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name);
      });
      for (const d of matchedEntries) {
        const isDir = d.isDirectory();
        const itemPath = `${dirPart}${d.name}${isDir ? sep : ""}`;
        let formatted = itemPath;
        if (quoteChar) {
          formatted = `${quoteChar}${itemPath}${isDir ? "" : quoteChar}`;
        } else if (/\s/.test(itemPath)) {
          formatted = `"${itemPath}${isDir ? "" : '"'}`;
        }
        addMatch(formatted, `${d.name}${isDir ? sep : ""}`, isDir);
      }
    } catch {}

    if (isFirstToken && !dirPart && !quoteChar) {
      const lowerCmd = namePart.toLowerCase();
      for (const cmd of COMMON_COMMANDS) {
        if (cmd.startsWith(lowerCmd)) {
          addMatch(cmd, cmd, false);
        }
      }
    }

    const commonPrefix = matches.length === 1
      ? matches[0].text
      : matches.length > 1
      ? computeCommonPrefix(matches.map((m) => m.text)) || rawToken
      : rawToken;

    return {
      ok: true,
      replaceStart,
      replaceEnd,
      prefix: rawToken,
      commonPrefix,
      candidates: matches.slice(0, 40),
      totalMatches: matches.length,
    };
  }

  function interruptShell(shellId) {
    assertShellEnabled();
    const entry = shells.get(String(shellId || ""));
    if (!entry) throw new Error("Shell session not found.");
    if (entry.status !== "running") return serializeShell(entry);
    appendChunk(entry, "meta", "^C\n");
    if (process.platform === "win32") {
      killChildProcessesWindows(entry.pid);
    } else {
      try {
        const child = execFile("pkill", ["-INT", "-P", String(entry.pid)], { timeout: 2000, windowsHide: true }, () => {});
        child.unref?.();
      } catch {
        try { entry.proc.kill("SIGINT"); } catch {}
      }
    }
    return serializeShell(entry);
  }

  function clearBuffer(shellId) {
    const entry = shells.get(String(shellId || ""));
    if (!entry) throw new Error("Shell session not found.");
    entry.chunks = [];
    entry.bufferBytes = 0;
    scheduleEmit(entry, "state");
    return serializeShell(entry);
  }

  function closeShell(shellId) {
    const id = String(shellId || "");
    const entry = shells.get(id);
    if (!entry) return { ok: true, closed: false };
    if (entry.emitTimer) {
      clearTimeout(entry.emitTimer);
      entry.emitTimer = null;
    }
    if (entry.status === "running") {
      killProcessTree(entry.proc);
    }
    shells.delete(id);
    events.emit("change", { type: "shell_state", shellId: id, status: "closed" });
    return { ok: true, closed: true };
  }

  function closeAll() {
    for (const entry of shells.values()) {
      if (entry.emitTimer) clearTimeout(entry.emitTimer);
      if (entry.status === "running") killProcessTree(entry.proc);
    }
    shells.clear();
  }

  return {
    events,
    openShell,
    listShells,
    readOutput,
    sendInput,
    completeInput,
    interruptShell,
    clearBuffer,
    closeShell,
    closeAll,
  };
}
