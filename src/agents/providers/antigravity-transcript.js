import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import { mapEffortForAgy, resolveAntigravityModelAndEffort } from "../model-catalog.js";
import { isPidAlive } from "../process-utils.js";
import { sanitizeSensitiveText } from "../store.js";
import { UUID_FIND_RE } from "./bin-resolve.js";

export const DEFAULT_STALE_REPLY_WAIT_WINDOW_MS = 120_000;

export function resolveAntigravityDaemonDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".gemini", "antigravity", "daemon");
}

export function resolveAntigravityBrainDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".gemini", "antigravity", "brain");
}

export function readAntigravityDefaultPlanModel(homeDir = os.homedir()) {
  const statePath = path.join(homeDir, ".gemini", "antigravity", "antigravity_state.pbtxt");
  if (!existsSync(statePath)) return "";
  try {
    const raw = readFileSync(statePath, "utf8");
    const match = raw.match(/^\s*last_selected_agent_model\s*:\s*(MODEL_[A-Z0-9_]+)\s*$/m);
    return match ? match[1].trim() : "";
  } catch {
    return "";
  }
}

export function findActiveAntigravityHub(daemonDirOverride = "") {
  const daemonDir = daemonDirOverride || resolveAntigravityDaemonDir();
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
    } catch {
      continue;
    }
  }
  return null;
}

export function buildAgentApiEnv(hub) {
  const env = childEnvironment();
  for (const key of Object.keys(env)) {
    if (/^ANTIGRAVITY_/i.test(key)) {
      delete env[key];
    }
  }
  env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${hub.httpPort}`;
  env.ANTIGRAVITY_CSRF_TOKEN = hub.csrfToken;
  return env;
}

export function fingerprintTranscriptEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  return JSON.stringify({
    type: entry.type || "",
    status: entry.status || "",
    timestamp: entry.timestamp || entry.created_at || entry.time || "",
    content: sanitizeSensitiveText(entry.content || ""),
    toolCalls: Array.isArray(entry.tool_calls)
      ? entry.tool_calls.map((tc) => ({ id: tc?.id || "", name: tc?.name || "" }))
      : [],
  });
}

export function readTranscriptTail(conversationId, maxLines = 12, brainDir = resolveAntigravityBrainDir()) {
  const compactPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
  const fullPath = path.join(brainDir, conversationId, ".system_generated", "logs", "transcript_full.jsonl");
  const target = existsSync(compactPath) ? compactPath : existsSync(fullPath) ? fullPath : "";
  if (!target) {
    return {
      entries: [],
      mtimeMs: 0,
      size: 0,
      lineCount: 0,
      tailFingerprint: "",
      plannerLineIndex: -1,
      plannerFingerprint: "",
    };
  }

  try {
    const st = statSync(target);
    const raw = readFileSync(target, "utf8");
    const allLines = raw.split(/\r?\n/).filter(Boolean);
    const lineCount = allLines.length;
    const startIdx = Math.max(0, lineCount - maxLines);
    const lines = allLines.slice(startIdx);
    const entries = [];
    let plannerLineIndex = -1;
    let plannerEntry = null;
    let skippedLines = 0;
    for (let i = 0; i < lines.length; i += 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        entries.push(parsed);
        if (parsed?.type === "PLANNER_RESPONSE" || parsed?.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
          plannerLineIndex = startIdx + i;
          plannerEntry = parsed;
        }
      } catch {
        skippedLines += 1;
        continue;
      }
    }
    const lastEntry = entries.length ? entries[entries.length - 1] : null;
    return {
      entries,
      mtimeMs: st.mtimeMs,
      size: st.size,
      lineCount,
      skippedLines,
      tailFingerprint: fingerprintTranscriptEntry(lastEntry),
      plannerLineIndex,
      plannerFingerprint: fingerprintTranscriptEntry(plannerEntry),
    };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.error(`[AntigravityTranscript] Failed to read ${transcriptPath}:`, err instanceof Error ? err.message : String(err));
    }
    return {
      entries: [],
      mtimeMs: 0,
      size: 0,
      lineCount: 0,
      skippedLines: 0,
      tailFingerprint: "",
      plannerLineIndex: -1,
      plannerFingerprint: "",
      ...(err?.code !== "ENOENT" ? { error: err instanceof Error ? err.message : String(err) } : {}),
    };
  }
}

function extractAskSummary(entry, rawArgs, fallback = "") {
  const args =
    typeof rawArgs === "string"
      ? (() => {
          try {
            return JSON.parse(rawArgs);
          } catch {
            return {};
          }
        })()
      : rawArgs && typeof rawArgs === "object"
      ? rawArgs
      : {};
  const q0 = Array.isArray(args.questions) ? args.questions[0]?.question : "";
  const cand = q0 || args.question || args.prompt || entry?.content || fallback || "";
  return sanitizeSensitiveText(String(cand || "")).trim().slice(0, 600);
}

function isWaitingToolStatus(status) {
  return /(?:wait|pending_confirmation|requires_confirmation|pending_approval|approval)/i.test(String(status || ""));
}

export function inferAntigravityState(entries, mtimeMs, nowMs = Date.now()) {
  if (!entries.length) {
    return { status: "working", summary: "", inputRequests: null };
  }
  const last = entries[entries.length - 1];
  const ageMs = nowMs - mtimeMs;
  const lastPlanner = [...entries].reverse().find((e) => e.type === "PLANNER_RESPONSE");
  const contentPreview = sanitizeSensitiveText(lastPlanner?.content || last?.content || "").trim();

  if (last.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    const stepStatus = String(last.status || "").trim();
    if (!/^(?:cancel(?:led|ed)?|error|failed|done|completed)$/i.test(stepStatus)) {
      const reqId = String(last.id || last.step_id || "").trim();
      const promptText = extractAskSummary(last, last.args ?? last.arguments ?? last.ask_question ?? last.payload, contentPreview);
      return {
        status: "input_required",
        summary: promptText || "Waiting for user input via ask_question.",
        inputRequests: {
          ask_question: {
            kind: "question",
            ...(reqId ? { requestId: reqId } : {}),
            prompt: promptText || "Agent requested user input.",
          },
        },
      };
    }
  }

  if (last.type === "PLANNER_RESPONSE") {
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
    const askCall = toolCalls.find((tc) => tc?.name === "ask_question" && !/^(?:cancel(?:led|ed)?|error|failed)$/i.test(String(tc?.status || "")));
    if (askCall) {
      const reqId = String(askCall.id || "").trim();
      const promptText = extractAskSummary(last, askCall.args ?? askCall.arguments, contentPreview) || contentPreview.slice(0, 600);
      return {
        status: "input_required",
        summary: promptText || "Waiting for user input via ask_question.",
        inputRequests: {
          ask_question: {
            kind: "question",
            ...(reqId ? { requestId: reqId } : {}),
            prompt: promptText || "Agent requested user input.",
          },
        },
      };
    }
    const waitingCall = toolCalls.find((tc) => isWaitingToolStatus(tc?.status));
    if (waitingCall) {
      const args = waitingCall.args && typeof waitingCall.args === "object" ? waitingCall.args : {};
      const cmd = sanitizeSensitiveText(String(args.CommandLine || args.command || args.Path || args.TargetFile || "")).trim();
      const reqId = String(waitingCall.id || "").trim();
      const title = sanitizeSensitiveText(String(waitingCall.name || "tool")).trim();
      const summary = cmd ? `${title}: ${cmd}` : contentPreview.slice(0, 400) || `Waiting approval for ${title}`;
      return {
        status: "input_required",
        summary,
        inputRequests: {
          approval: {
            kind: "approval",
            ...(reqId ? { requestId: reqId } : {}),
            toolName: title,
            ...(cmd ? { command: cmd } : {}),
            summary,
          },
        },
      };
    }
    if (toolCalls.length === 0 && last.status === "DONE") {
      return {
        status: "completed",
        summary: contentPreview.slice(0, 2000),
        inputRequests: null,
      };
    }
  }

  if (isWaitingToolStatus(last.status)) {
    const summary = contentPreview.slice(0, 600) || `Waiting confirmation (${last.type || "step"})`;
    return {
      status: "input_required",
      summary,
      inputRequests: {
        approval: {
          kind: "approval",
          ...(last.id ? { requestId: String(last.id) } : {}),
          summary,
        },
      },
    };
  }

  if (ageMs > 180_000 && lastPlanner && (!Array.isArray(lastPlanner.tool_calls) || lastPlanner.tool_calls.length === 0)) {
    return {
      status: "completed",
      summary: contentPreview.slice(0, 2000),
      inputRequests: null,
    };
  }

  return {
    status: "working",
    summary: contentPreview.slice(0, 600) || `Last step: ${last.type || "running"}`,
    inputRequests: null,
  };
}

export function captureTranscriptBaseline(conversationId, brainDir = resolveAntigravityBrainDir(), nowMs = Date.now()) {
  if (!conversationId) {
    return {
      dispatchedAtMs: nowMs,
      baselineMtimeMs: 0,
      baselineSize: 0,
      baselineLineCount: 0,
      baselineSummary: "",
      baselineTailFingerprint: "",
      baselinePlannerLineIndex: -1,
      baselinePlannerFingerprint: "",
    };
  }
  const tail = readTranscriptTail(conversationId, 16, brainDir);
  const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs);
  return {
    dispatchedAtMs: nowMs,
    baselineMtimeMs: tail.mtimeMs,
    baselineSize: tail.size,
    baselineLineCount: tail.lineCount,
    baselineSummary: inferred.summary || "",
    baselineTailFingerprint: tail.tailFingerprint || "",
    baselinePlannerLineIndex: tail.plannerLineIndex,
    baselinePlannerFingerprint: tail.plannerFingerprint || "",
  };
}

export function hasDispatchBaseline(task) {
  if (!task || typeof task !== "object") return false;
  return (
    Number.isFinite(task.dispatchedAtMs) ||
    Number.isFinite(task.baselineMtimeMs) ||
    Number.isFinite(task.baselineLineCount) ||
    typeof task.baselineSummary === "string" ||
    typeof task.baselineTailFingerprint === "string" ||
    typeof task.baselinePlannerFingerprint === "string"
  );
}

export function isTranscriptStillAtBaseline(tail, inferred, task, nowMs, waitWindowMs = DEFAULT_STALE_REPLY_WAIT_WINDOW_MS) {
  if (!hasDispatchBaseline(task)) return false;

  const baselineMtimeMs = Number.isFinite(task.baselineMtimeMs) ? Number(task.baselineMtimeMs) : 0;
  const baselineSize = Number.isFinite(task.baselineSize) ? Number(task.baselineSize) : 0;
  const baselineLineCount = Number.isFinite(task.baselineLineCount) ? Number(task.baselineLineCount) : 0;
  const baselineSummary = typeof task.baselineSummary === "string" ? task.baselineSummary : "";
  const baselineTailFingerprint =
    typeof task.baselineTailFingerprint === "string" ? task.baselineTailFingerprint : "";
  const baselinePlannerFingerprint =
    typeof task.baselinePlannerFingerprint === "string" ? task.baselinePlannerFingerprint : "";
  const dispatchedAtMs = Number.isFinite(task.dispatchedAtMs)
    ? Number(task.dispatchedAtMs)
    : Date.parse(task.createdAt || "") || 0;

  const hadExistingTranscript =
    baselineMtimeMs > 0 ||
    baselineLineCount > 0 ||
    baselineSize > 0 ||
    Boolean(baselineTailFingerprint) ||
    Boolean(baselinePlannerFingerprint) ||
    Boolean(baselineSummary);

  if (!hadExistingTranscript) {
    return tail.entries.length === 0;
  }

  if (tail.entries.length === 0) {
    return true;
  }

  const hasNewPlannerLine = baselineLineCount > 0 && tail.plannerLineIndex >= baselineLineCount;
  const tailChanged = Boolean(baselineTailFingerprint) && tail.tailFingerprint !== baselineTailFingerprint;
  const plannerChanged =
    Boolean(baselinePlannerFingerprint) && tail.plannerFingerprint !== baselinePlannerFingerprint;
  const summaryChanged = Boolean(baselineSummary) && inferred.summary !== baselineSummary;

  if (hasNewPlannerLine) {
    return false;
  }

  if (
    inferred?.status === "input_required" &&
    (tail.lineCount > baselineLineCount || tailChanged || (tail.mtimeMs > baselineMtimeMs && summaryChanged))
  ) {
    return false;
  }

  if (baselineLineCount > 0 && tail.lineCount > baselineLineCount && !hasNewPlannerLine) {
    return true;
  }

  const exactContentUnchanged =
    baselineLineCount > 0 &&
    tail.lineCount === baselineLineCount &&
    (baselineSize <= 0 || tail.size === baselineSize) &&
    (!baselineTailFingerprint || !tailChanged) &&
    (!baselinePlannerFingerprint || !plannerChanged) &&
    (!baselineSummary || !summaryChanged);

  if (exactContentUnchanged) {
    return true;
  }

  if (tail.mtimeMs <= baselineMtimeMs && !plannerChanged && !summaryChanged && !tailChanged) {
    return true;
  }

  const elapsedMs = dispatchedAtMs > 0 ? Math.max(0, nowMs - dispatchedAtMs) : 0;
  const replyUnchanged =
    (!baselinePlannerFingerprint || !plannerChanged) &&
    (!baselineTailFingerprint || !tailChanged) &&
    (!baselineSummary || !summaryChanged);

  if (replyUnchanged && elapsedMs < waitWindowMs) {
    return true;
  }

  return false;
}

export function parseAgyStreamLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;
  try {
    const obj = JSON.parse(trimmed);
    const sid =
      obj.conversation_id ||
      obj.conversationId ||
      obj.session_id ||
      obj.sessionId ||
      obj.result?.conversation_id ||
      obj.step_update?.conversation_id;
    if (typeof sid === "string" && sid.trim()) {
      state.sessionId = sid.trim();
    }
    if (typeof obj.result === "string" && obj.result.trim()) {
      state.finalMessage = obj.result;
    } else if (typeof obj.result?.response === "string" && obj.result.response.trim()) {
      state.finalMessage = obj.result.response;
    } else if (typeof obj.step_update?.text_delta === "string" && obj.step_update.text_delta) {
      state.finalMessage = `${state.finalMessage || ""}${obj.step_update.text_delta}`;
    } else if (typeof obj.text === "string" && obj.text) {
      state.finalMessage = obj.type === "delta" ? `${state.finalMessage}${obj.text}` : obj.text;
    } else if (typeof obj.delta === "string" && obj.delta) {
      state.finalMessage = `${state.finalMessage}${obj.delta}`;
    } else if (typeof obj.message?.content === "string" && obj.message.content) {
      state.finalMessage = obj.message.content;
    } else if (Array.isArray(obj.message?.content)) {
      const joined = obj.message.content
        .map((item) => (typeof item === "string" ? item : item?.text || ""))
        .filter(Boolean)
        .join("\n");
      if (joined) state.finalMessage = joined;
    }
  } catch {
    const uuidHit = trimmed.match(UUID_FIND_RE);
    if (uuidHit && !state.sessionId) state.sessionId = uuidHit[0];
    if (!state.finalMessage) state.finalMessage = trimmed;
  }
}

export function buildAgyArgs({ prompt, model = "", effort = "", profile = "", mode = "", conversationId = "", cwd = "" }) {
  const resolvedMode = ["accept-edits", "plan"].includes(mode)
    ? mode
    : ["accept-edits", "plan"].includes(profile)
    ? profile
    : "accept-edits";
  const resolved = model
    ? resolveAntigravityModelAndEffort({ model, effort, allowDefaultFallback: false })
    : { slugModel: "", effort: mapEffortForAgy(effort) };
  const effectiveModel = resolved.slugModel || (String(model || "").trim() && !/^MODEL_[A-Z0-9_]+$/i.test(String(model).trim()) ? String(model).trim() : "");
  const effectiveEffort = resolved.effort || mapEffortForAgy(effort);
  const args = ["--output-format", "stream-json", "--mode", resolvedMode];
  if (resolvedMode !== "plan") {
    args.push("--dangerously-skip-permissions");
  }
  if (cwd && !conversationId) args.push("--add-dir", cwd);
  if (effectiveModel) args.push("--model", effectiveModel);
  if (effectiveEffort) args.push("--effort", effectiveEffort);
  if (conversationId) args.push("--conversation", conversationId);
  args.push("-p", prompt);
  return args;
}
