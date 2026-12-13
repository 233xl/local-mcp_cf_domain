import { childEnvironment } from "../core/config.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveElectronNodeExecPath, shouldInjectElectronRunAsNode } from "../agents/process-utils.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";

const execFileAsync = promisify(execFile);
const MAX_DIAGNOSTICS = 200;

export function buildDiagnosticExecution(
  argv,
  {
    baseEnv = childEnvironment(),
    execPath = process.execPath,
    versions = process.versions,
    platform = process.platform,
    existsSyncFn = existsSync,
  } = {}
) {
  const env = { ...baseEnv };
  let bin = String(argv?.[0] ?? "");
  if (bin === execPath && shouldInjectElectronRunAsNode(execPath, versions)) {
    env.ELECTRON_RUN_AS_NODE = "1";
    if (platform === "darwin") {
      bin = resolveElectronNodeExecPath(bin, { platform, existsSyncFn });
    }
  }
  return { bin, args: argv.slice(1), env };
}

async function execTool(argv, cwd, timeoutMs) {
  const spec = buildDiagnosticExecution(argv);
  try {
    const result = await execFileAsync(spec.bin, spec.args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: spec.env,
      windowsHide: true,
    });
    return { exitCode: 0, timedOut: false, maxBufferExceeded: false, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      const timedOut = Boolean(error.killed || error.code === "ETIMEDOUT");
      const maxBufferExceeded = error.code === "ERR_CHILD_PROCESS_MAXBUFFER_EXCEEDED";
      return {
        exitCode: timedOut ? 124 : (typeof error.code === "number" ? error.code : 1),
        timedOut,
        maxBufferExceeded,
        stdout: error.stdout ?? "",
        stderr: error.stderr || String(error.message ?? ""),
      };
    }
    throw error;
  }
}

function parseTsc(output) {
  const findings = [];
  const rx = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+([^:\s]+):\s+(.*)$/;
  for (const line of String(output || "").split(/\r?\n/)) {
    const m = line.match(rx);
    if (m) {
      findings.push({
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4],
        code: m[5],
        message: m[6],
        source: "tsc",
      });
    }
  }
  return findings;
}

function parseEslint(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`ESLint JSON parse failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("ESLint output is not a JSON array.");
  }
  return parsed.flatMap((entry) =>
    (entry.messages || []).map((msg) => ({
      file: entry.filePath,
      line: msg.line ?? 1,
      column: msg.column ?? 1,
      severity: msg.severity === 2 ? "error" : "warning",
      code: String(msg.ruleId ?? ""),
      message: msg.message,
      source: "eslint",
    }))
  );
}

function parseRuff(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Ruff JSON parse failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Ruff output is not a JSON array.");
  }
  return parsed.map((item) => ({
    file: item.filename ?? "",
    line: item.location?.row ?? item.row ?? 1,
    column: item.location?.column ?? item.column ?? 1,
    severity: String(item.code ?? "").startsWith("E") ? "error" : "warning",
    code: String(item.code ?? ""),
    message: item.message ?? "",
    source: "ruff",
  }));
}

export function createDiagnosticsTools({ config, auth }) {
  return [
    {
      name: "code_diagnostics",
      title: "Code diagnostics",
      description: "Run tsc, ESLint, and ruff diagnostics.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Checking project code diagnostics", "Code diagnostics ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        const projectPath = await config.resolveAllowedPath(args.path || ".", { mustExist: true });
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 60000) || 60000, 1000), 120000);
        const checks = [];
        const diagnostics = [];
        let totalFindings = 0;

        const runOne = async (name, argv, parser) => {
          try {
            const res = await execTool(argv, projectPath, timeoutMs);
            if (res.timedOut) {
              checks.push({ name, ran: false, detail: `Timed out after ${timeoutMs}ms` });
              return;
            }
            if (res.maxBufferExceeded) {
              checks.push({ name, ran: false, detail: "Output exceeded maxBuffer (16 MB)" });
              return;
            }
            const parsed = parser(res.stdout);
            if (res.exitCode !== 0 && parsed.length === 0 && !String(res.stdout || "").trim() && String(res.stderr || "").trim()) {
              checks.push({
                name,
                ran: false,
                detail: `exit code ${res.exitCode}: ${String(res.stderr).trim().slice(0, 400)}`,
              });
              return;
            }
            totalFindings += parsed.length;
            checks.push({ name, ran: true, detail: `${parsed.length} finding(s), exit code ${res.exitCode}` });
            for (const item of parsed) {
              if (diagnostics.length >= MAX_DIAGNOSTICS) break;
              diagnostics.push(item);
            }
          } catch (error) {
            checks.push({ name, ran: false, detail: error instanceof Error ? error.message : String(error) });
          }
        };

        const tscBin = path.join(projectPath, "node_modules", "typescript", "bin", "tsc");
        const eslintBin = path.join(projectPath, "node_modules", "eslint", "bin", "eslint.js");
        if (existsSync(path.join(projectPath, "package.json")) && existsSync(tscBin)) {
          await runOne("tsc", [process.execPath, tscBin, "--noEmit", "--pretty", "false"], parseTsc);
        } else {
          checks.push({ name: "tsc", ran: false, detail: "TypeScript not installed in this project." });
        }

        if (existsSync(eslintBin)) {
          await runOne("eslint", [process.execPath, eslintBin, "-f", "json", "."], parseEslint);
        } else {
          checks.push({ name: "eslint", ran: false, detail: "ESLint not installed in this project." });
        }

        const hasRuff =
          existsSync(path.join(projectPath, "ruff.toml")) ||
          existsSync(path.join(projectPath, ".ruff.toml")) ||
          existsSync(path.join(projectPath, "pyproject.toml"));
        if (hasRuff) {
          await runOne("ruff", ["python", "-m", "ruff", "check", "--output-format", "json", "."], parseRuff);
        } else {
          checks.push({ name: "ruff", ran: false, detail: "No ruff.toml or pyproject.toml found." });
        }

        const omittedCount = Math.max(0, totalFindings - diagnostics.length);
        const payload = {
          path: projectPath,
          checks,
          diagnostics,
          totalFindings,
          omittedCount,
          truncated: totalFindings > MAX_DIAGNOSTICS,
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
