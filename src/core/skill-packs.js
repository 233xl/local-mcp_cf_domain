import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRuntimeLocale } from "../ui/copy.js";
import { TOOL_CATALOG, resolveCatalogParentDir, resolveCatalogSkillDir } from "./tool-catalog.js";

const CALENDAR_MARKER = "<!-- localmcp-managed: localmcp-calendar -->";

const CALENDAR_SCRIPT = `import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function getStorageDir() {
  const base = process.env.LOCALMCP_CALENDAR_DIR || path.join(os.homedir(), ".local-mcp", "calendar");
  fs.mkdirSync(path.join(base, "ics"), { recursive: true });
  return base;
}

function loadLedger(storageDir) {
  const file = path.join(storageDir, "events.json");
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) {
      throw new Error("Calendar ledger root must be a JSON array.");
    }
    return parsed;
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    try {
      const backupPath = file + ".corrupt-" + Date.now();
      fs.copyFileSync(file, backupPath);
    } catch {}
    throw new Error("Failed to load calendar ledger (" + file + "): " + (err instanceof Error ? err.message : String(err)));
  }
}

function saveLedger(storageDir, events) {
  const file = path.join(storageDir, "events.json");
  fs.writeFileSync(file, JSON.stringify(events, null, 2) + "\\n", "utf8");
}

function parseDateInput(raw, label) {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new Error(\`Invalid \${label} datetime: "\${raw}". Expected ISO format like 2026-12-07T15:00\`);
  }
  return d;
}

function toIcsUtcTimestamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\\.\\d{3}Z$/, "Z");
}

function escapeIcsText(value) {
  return String(value || "")
    .replace(/\\\\/g, "\\\\\\\\")
    .replace(/\\r?\\n/g, "\\\\n")
    .replace(/;/g, "\\\\;")
    .replace(/,/g, "\\\\,");
}

function buildIcsContent(ev) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//LocalMCP//Calendar Skill//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    \`UID:\${ev.id}@localmcp.local\`,
    \`DTSTAMP:\${toIcsUtcTimestamp(new Date())}\`,
    \`DTSTART:\${toIcsUtcTimestamp(new Date(ev.start))}\`,
    \`DTEND:\${toIcsUtcTimestamp(new Date(ev.end))}\`,
    \`SUMMARY:\${escapeIcsText(ev.title)}\`,
  ];
  if (ev.location) lines.push(\`LOCATION:\${escapeIcsText(ev.location)}\`);
  if (ev.notes) lines.push(\`DESCRIPTION:\${escapeIcsText(ev.notes)}\`);
  if (Number.isFinite(ev.reminderMinutes) && ev.reminderMinutes >= 0) {
    lines.push(
      "BEGIN:VALARM",
      \`TRIGGER:-PT\${Math.round(ev.reminderMinutes)}M\`,
      "ACTION:DISPLAY",
      \`DESCRIPTION:\${escapeIcsText(ev.title)}\`,
      "END:VALARM"
    );
  }
  lines.push("END:VEVENT", "END:VCALENDAR", "");
  return lines.join("\\r\\n");
}

function syncMacCalendarAdd(ev, calendarName = "") {
  const jxa = \`
    const payload = JSON.parse(ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("__LOCALMCP_CAL_PAYLOAD")));
    const Calendar = Application("Calendar");
    const cals = Calendar.calendars();
    if (!cals.length) throw new Error("No calendars available in Calendar.app");
    let target = null;
    if (payload.calendarName) {
      target = cals.find(c => c.name() === payload.calendarName) || null;
    }
    if (!target) {
      target = cals.find(c => {
        try { return c.writable(); } catch (e) { return true; }
      }) || cals[0];
    }
    const item = Calendar.Event({
      summary: payload.title,
      startDate: new Date(payload.start),
      endDate: new Date(payload.end),
      location: payload.location || "",
      description: payload.notes || ""
    });
    target.events.push(item);
    if (typeof payload.reminderMinutes === "number" && payload.reminderMinutes >= 0) {
      item.displayAlarms.push(Calendar.DisplayAlarm({ triggerInterval: -Math.round(payload.reminderMinutes * 60) }));
    }
    JSON.stringify({ uid: item.uid(), calendar: target.name() });
  \`;
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
    encoding: "utf8",
    timeout: 12000,
    windowsHide: true,
    env: {
      ...process.env,
      __LOCALMCP_CAL_PAYLOAD: JSON.stringify({ ...ev, calendarName }),
    },
  });
  return JSON.parse(out.trim());
}

function queryMacCalendarEvents(fromDate, toDate) {
  const jxa = \`
    const win = JSON.parse(ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("__LOCALMCP_CAL_WIN")));
    const from = new Date(win.from);
    const to = new Date(win.to);
    const Calendar = Application("Calendar");
    const results = [];
    for (const cal of Calendar.calendars()) {
      let matches = [];
      try {
        matches = cal.events.whose({
          _and: [
            { startDate: { _greaterThanEquals: from } },
            { startDate: { _lessThanEquals: to } }
          ]
        })();
      } catch (e) { continue; }
      for (const ev of matches) {
        try {
          results.push({
            id: ev.uid(),
            title: ev.summary(),
            start: ev.startDate().toISOString(),
            end: ev.endDate().toISOString(),
            location: ev.location() || "",
            calendar: cal.name(),
            provider: "macos-calendar"
          });
        } catch (e) {}
      }
    }
    JSON.stringify(results);
  \`;
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
    encoding: "utf8",
    timeout: 12000,
    windowsHide: true,
    env: {
      ...process.env,
      __LOCALMCP_CAL_WIN: JSON.stringify({ from: fromDate.toISOString(), to: toDate.toISOString() }),
    },
  });
  return JSON.parse(out.trim());
}

function removeMacCalendarEvent(nativeUid) {
  if (!nativeUid) return false;
  const jxa = \`
    const uid = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("__LOCALMCP_CAL_UID"));
    const Calendar = Application("Calendar");
    let removed = false;
    for (const cal of Calendar.calendars()) {
      try {
        const hits = cal.events.whose({ uid: uid })();
        for (const h of hits) { Calendar.delete(h); removed = true; }
      } catch (e) {}
    }
    JSON.stringify({ removed });
  \`;
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: { ...process.env, __LOCALMCP_CAL_UID: String(nativeUid) },
  });
  return Boolean(JSON.parse(out.trim()).removed);
}

function syncWindowsOutlookComAdd(ev) {
  const psScript = \`
    $ErrorActionPreference = 'Stop'
    $payload = $env:__LOCALMCP_CAL_PAYLOAD | ConvertFrom-Json
    $outlook = New-Object -ComObject Outlook.Application
    $appt = $outlook.CreateItem(1)
    $appt.Subject = [string]$payload.title
    $appt.Start = [datetime]::Parse([string]$payload.start).ToLocalTime()
    $appt.End = [datetime]::Parse([string]$payload.end).ToLocalTime()
    if ($payload.location) { $appt.Location = [string]$payload.location }
    if ($payload.notes) { $appt.Body = [string]$payload.notes }
    if ($null -ne $payload.reminderMinutes -and [int]$payload.reminderMinutes -ge 0) {
      $appt.ReminderSet = $true
      $appt.ReminderMinutesBeforeStart = [int]$payload.reminderMinutes
    } else {
      $appt.ReminderSet = $false
    }
    $appt.Save()
    @{ entryId = [string]$appt.EntryID } | ConvertTo-Json -Compress
  \`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, __LOCALMCP_CAL_PAYLOAD: JSON.stringify(ev) },
    }
  );
  return JSON.parse(out.trim());
}

function removeWindowsOutlookComEvent(entryId) {
  if (!entryId) return false;
  const psScript = \`
    $ErrorActionPreference = 'Stop'
    $outlook = New-Object -ComObject Outlook.Application
    $ns = $outlook.GetNamespace('MAPI')
    $item = $ns.GetItemFromID($env:__LOCALMCP_CAL_ENTRY_ID)
    if ($null -ne $item) { $item.Delete(); @{ removed = $true } | ConvertTo-Json -Compress }
    else { @{ removed = $false } | ConvertTo-Json -Compress }
  \`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, __LOCALMCP_CAL_ENTRY_ID: String(entryId) },
    }
  );
  return Boolean(JSON.parse(out.trim()).removed);
}

function openSystemCalendarFile(icsPath) {
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/c", "start", "", icsPath], { timeout: 6000, windowsHide: true });
    return true;
  }
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/open", [icsPath], { timeout: 6000, windowsHide: true });
    return true;
  }
  return false;
}

const { command, flags } = parseArgs(process.argv.slice(2));
const storageDir = getStorageDir();
const isMock = process.env.LOCALMCP_CALENDAR_MOCK === "1";

if (command === "add") {
  const title = String(flags.title || "").trim();
  if (!title) throw new Error("Missing required --title");
  if (!flags.start) throw new Error("Missing required --start (e.g. 2026-12-07T15:00)");

  const startDate = parseDateInput(String(flags.start), "start");
  const durationMinutes = Number(flags.duration || 60);
  const endDate = flags.end
    ? parseDateInput(String(flags.end), "end")
    : new Date(startDate.getTime() + Math.max(durationMinutes, 5) * 60 * 1000);
  if (endDate <= startDate) {
    throw new Error("Event end time must be after start time");
  }

  const reminderMinutes = flags.reminder !== undefined ? Number(flags.reminder) : 15;
  const id = randomUUID();
  const icsPath = path.join(storageDir, "ics", \`\${id}.ics\`);
  const record = {
    id,
    title,
    start: startDate.toISOString(),
    end: endDate.toISOString(),
    location: flags.location ? String(flags.location).trim() : "",
    notes: flags.notes ? String(flags.notes).trim() : "",
    reminderMinutes: Number.isFinite(reminderMinutes) ? reminderMinutes : 15,
    calendar: flags.calendar ? String(flags.calendar).trim() : "",
    icsPath,
    provider: "ics-ledger",
    nativeId: "",
    openedInApp: false,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(icsPath, buildIcsContent(record), "utf8");

  const warnings = [];
  if (!isMock) {
    if (process.platform === "darwin") {
      try {
        const res = syncMacCalendarAdd(record, record.calendar);
        record.provider = "macos-calendar";
        record.nativeId = res.uid || "";
        if (res.calendar) record.calendar = res.calendar;
      } catch (err) {
        warnings.push("macOS Calendar sync failed: " + (err instanceof Error ? err.message : String(err)));
        if (flags.open) {
          try { record.openedInApp = openSystemCalendarFile(icsPath); } catch {}
        }
      }
    } else if (process.platform === "win32") {
      try {
        const res = syncWindowsOutlookComAdd(record);
        record.provider = "windows-outlook-com";
        record.nativeId = res.entryId || "";
      } catch (err) {
        record.provider = "windows-ics";
        warnings.push("Windows Outlook sync failed (saved ICS instead): " + (err instanceof Error ? err.message : String(err)));
      }
      if (flags.open) {
        try { record.openedInApp = openSystemCalendarFile(icsPath); } catch {}
      }
    }
  }

  const events = loadLedger(storageDir);
  events.push(record);
  events.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  saveLedger(storageDir, events);

  const addOut = { ok: true, action: "add", event: record };
  if (warnings.length > 0) addOut.warnings = warnings;
  console.log(JSON.stringify(addOut, null, 2));
} else if (command === "list") {
  const days = Math.min(Math.max(Number(flags.days || 7) || 7, 1), 365);
  const fromDate = flags.from ? parseDateInput(String(flags.from), "from") : new Date();
  const toDate = new Date(fromDate.getTime() + days * 24 * 60 * 60 * 1000);

  const ledger = loadLedger(storageDir).filter((ev) => {
    const t = new Date(ev.end || ev.start).getTime();
    const s = new Date(ev.start).getTime();
    return t >= fromDate.getTime() && s <= toDate.getTime();
  });

  const merged = [...ledger];
  const warnings = [];
  if (!isMock && process.platform === "darwin") {
    try {
      const macEvents = queryMacCalendarEvents(fromDate, toDate);
      const knownNativeIds = new Set(ledger.map((e) => e.nativeId).filter(Boolean));
      for (const me of macEvents) {
        if (!knownNativeIds.has(me.id)) merged.push(me);
      }
    } catch (err) {
      warnings.push("macOS Calendar query failed: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  merged.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  const listOut = {
    ok: true,
    action: "list",
    ...(warnings.length > 0 ? { warnings } : {}),
    from: fromDate.toISOString(),
    to: toDate.toISOString(),
    count: merged.length,
    events: merged,
  };
  console.log(JSON.stringify(listOut, null, 2));
} else if (command === "remove" || command === "delete") {
  const targetId = String(flags.id || "").trim();
  if (!targetId) throw new Error("Missing required --id <EVENT_ID>");
  const events = loadLedger(storageDir);
  const idx = events.findIndex((e) => e.id === targetId || e.nativeId === targetId);
  let removedRecord = null;
  if (idx >= 0) {
    [removedRecord] = events.splice(idx, 1);
    saveLedger(storageDir, events);
    if (removedRecord.icsPath && fs.existsSync(removedRecord.icsPath)) {
      try { fs.unlinkSync(removedRecord.icsPath); } catch {}
    }
  }

  let nativeRemoved = false;
  if (!isMock) {
    const nativeId = removedRecord?.nativeId || targetId;
    if (process.platform === "darwin") {
      try { nativeRemoved = removeMacCalendarEvent(nativeId); } catch {}
    } else if (process.platform === "win32" && removedRecord?.provider === "windows-outlook-com") {
      try { nativeRemoved = removeWindowsOutlookComEvent(nativeId); } catch {}
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: Boolean(removedRecord || nativeRemoved),
        action: "remove",
        id: targetId,
        nativeRemoved,
      },
      null,
      2
    )
  );
} else {
  console.log(
    JSON.stringify(
      {
        usage: [
          'node calendar.mjs add --title "Team Sync" --start "2026-12-07T15:00" [--end "2026-12-07T16:00" | --duration 60] [--location "..."] [--notes "..."] [--reminder 15] [--open]',
          'node calendar.mjs list [--days 7] [--from "2026-12-07T00:00"]',
          'node calendar.mjs remove --id "<EVENT_ID>"',
        ],
      },
      null,
      2
    )
  );
}
`;

export const BUILTIN_SKILL_PACKS = [
  {
    id: "calendar",
    skillName: "localmcp-calendar",
    marker: CALENDAR_MARKER,
    platforms: ["win32", "darwin"],
    platformBadge: "WIN · MAC",
    i18n: {
      zh: {
        title: "本地日程写入与查询",
        summary: "兼容 Windows 与 macOS：写入日程提醒、查询近期安排、生成标准 ICS 日历项",
        skillMd: `---
name: localmcp-calendar
description: ${JSON.stringify("跨平台读写本机系统日历与日程提醒（兼容 Windows 与 macOS）。当用户要求「写日程」「加个日历提醒」「排个会」「预约时间」「查看今天或近期日程」「删除日程」时触发。")}
---
${CALENDAR_MARKER}

# 本地日程写入与查询（localmcp-calendar）

## 触发词与适用场景
- 用户说「帮我写个日程」「记个明天下午三点的会议提醒」「加到电脑日历里」
- 用户询问「看看我接下来几天有什么日程安排」「把刚才那个日程删掉」

## 跨平台运行机制
- **macOS**：通过原生 \`Calendar.app\`（JXA / osascript）直接写入系统日历并设置弹窗提醒，同时归档标准 \`.ics\` 与本地台账。
- **Windows**：自动检测经典版 Outlook COM 直接写入系统日历；若使用新版 Windows 日历 / New Outlook，则生成标准 RFC 5545 \`.ics\` 日历文件并写入本地日程台账（附加 \`--open\` 可直接拉起系统默认日历确认窗）。

## 命令用法（在本技能目录内执行）
1. **新建日程**：
   \`node calendar.mjs add --title "项目评审" --start "2026-12-07T15:00" --duration 60 --location "线上会议" --notes "核对 v0.1.4 清单" --reminder 15\`
   - \`--start\`（必填）：本地或带时区的时间，格式 \`YYYY-MM-DDTHH:mm\`
   - \`--end\` 或 \`--duration\`（选填）：结束时间或持续分钟数（默认 \`60\` 分钟）
   - \`--reminder\`（选填）：提前提醒分钟数（默认 \`15\` 分钟）
   - \`--open\`（选填）：在 Windows 新版日历中自动唤起系统日历导入卡片
2. **查询近期日程**：
   \`node calendar.mjs list --days 7\`
   可选 \`--from "2026-12-07T00:00"\` 指定起始时间。
3. **删除日程**：
   \`node calendar.mjs remove --id "<EVENT_ID>"\`
`,
      },
      en: {
        title: "Local Calendar & Reminders",
        summary: "Windows & macOS compatible: create events, set reminders, query upcoming schedules, and export RFC 5545 ICS",
        skillMd: `---
name: localmcp-calendar
description: ${JSON.stringify("Create, list, and remove local calendar events and reminders on Windows and macOS. Trigger when the user asks to schedule a meeting, write a calendar event, set a local reminder, check upcoming schedules, or delete an appointment.")}
---
${CALENDAR_MARKER}

# Local Calendar & Reminders (localmcp-calendar)

## When to Trigger
- The user asks to add a meeting, appointment, deadline, or reminder to their computer calendar
- The user asks to check upcoming local events or remove a scheduled item

## Cross-Platform Behavior
- **macOS**: Writes directly into native \`Calendar.app\` via JXA (\`osascript\`) with display alarms, backed by a local \`.ics\` archive and ledger.
- **Windows**: Writes directly to Classic Outlook COM when installed, and generates RFC 5545 \`.ics\` files + a local JSON ledger (\`~/.local-mcp/calendar/events.json\`). Pass \`--open\` to open the \`.ics\` card in Windows Calendar / New Outlook.

## CLI Usage (run inside this skill directory)
1. **Add an event**:
   \`node calendar.mjs add --title "Design Review" --start "2026-12-07T15:00" --duration 60 --location "Zoom" --notes "Review release checklist" --reminder 15\`
   - \`--start\` (required): \`YYYY-MM-DDTHH:mm\`
   - \`--end\` or \`--duration\` (optional): End timestamp or duration in minutes (default \`60\`)
   - \`--reminder\` (optional): Minutes before start (default \`15\`)
   - \`--open\` (optional): Launch default OS calendar handler for the generated \`.ics\` file
2. **List upcoming events**:
   \`node calendar.mjs list --days 7\`
3. **Remove an event**:
   \`node calendar.mjs remove --id "<EVENT_ID>"\`
`,
      },
      ja: {
        title: "ローカル予定・リマインダー管理",
        summary: "Windows・macOS 対応：カレンダーへの予定追加、リマインダー設定、直近の予定確認（ICS 標準対応）",
        skillMd: `---
name: localmcp-calendar
description: ${JSON.stringify("Windows と macOS のシステムカレンダーに予定やリマインダーを追加・一覧表示・削除します。「予定を入れて」「カレンダーに登録」「リマインダーを設定」「今週の予定を確認」「予定を削除」などの依頼時に使用します。")}
---
${CALENDAR_MARKER}

# ローカル予定・リマインダー管理（localmcp-calendar）

## 使用タイミング
- 会議・予定・締め切り・リマインダーを PC のカレンダーに登録したいとき
- 直近のスケジュール一覧を確認したいとき、または登録済みの予定を削除したいとき

## OS 別の動作
- **macOS**：標準 \`Calendar.app\`（JXA / \`osascript\`）へ直接予定と通知アラームを書き込み、\`.ics\` とローカル台帳も保存します。
- **Windows**：Classic Outlook COM が利用可能な場合は直接登録し、標準 RFC 5545 \`.ics\` ファイルとローカル台帳（\`~/.local-mcp/calendar/events.json\`）を生成します（\`--open\` 指定で規定カレンダーアプリを起動可能）。

## コマンド（このスキルディレクトリ内で実行）
1. **予定を追加**：
   \`node calendar.mjs add --title "定例ミーティング" --start "2026-12-07T15:00" --duration 60 --location "オンライン" --notes "進捗確認" --reminder 15\`
2. **予定一覧を確認**：
   \`node calendar.mjs list --days 7\`
3. **予定を削除**：
   \`node calendar.mjs remove --id "<EVENT_ID>"\`
`,
      },
    },
    buildFiles(localeCode) {
      const copy = this.i18n[localeCode] || this.i18n.zh;
      const toLf = (s) => String(s || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
      return {
        "SKILL.md": toLf(copy.skillMd),
        "calendar.mjs": toLf(CALENDAR_SCRIPT),
      };
    },
  },
];

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

function same(a, b) {
  try {
    return path.relative(fs.realpathSync(a), fs.realpathSync(b)) === "";
  } catch {
    return false;
  }
}

function getPackById(packId) {
  const pack = BUILTIN_SKILL_PACKS.find((p) => p.id === packId || p.skillName === packId);
  if (!pack) throw new Error(`Unknown built-in skill pack: ${packId}`);
  return pack;
}

function resolvePrimaryPackDir(pack, primarySkillDir = "", homedir = os.homedir()) {
  const base = path.resolve(primarySkillDir || path.join(homedir, ".agents", "skills"));
  return path.join(base, pack.skillName);
}

export function isPackOwnedDir(pack, dirPath) {
  const st = stat(dirPath);
  if (!st?.isDirectory() || st.isSymbolicLink()) return false;
  const skillMd = path.join(dirPath, "SKILL.md");
  if (!stat(skillMd)?.isFile()) return false;
  try {
    return fs.readFileSync(skillMd, "utf8").includes(pack.marker);
  } catch {
    return false;
  }
}

export function isSkillPackInstalled(packId, { primarySkillDir = "", homedir = os.homedir() } = {}) {
  const pack = getPackById(packId);
  const dest = resolvePrimaryPackDir(pack, primarySkillDir, homedir);
  if (isPackOwnedDir(pack, dest)) return true;
  try {
    if (fs.existsSync(dest)) {
      return isPackOwnedDir(pack, fs.realpathSync(dest));
    }
  } catch {}
  return false;
}

export function installSkillPack(
  packId,
  {
    primarySkillDir = "",
    homedir = os.homedir(),
    locale = "auto",
    detectedEngines = new Set(),
  } = {}
) {
  const pack = getPackById(packId);
  const localeCode = resolveRuntimeLocale(locale);
  const files = pack.buildFiles(localeCode);
  const dest = resolvePrimaryPackDir(pack, primarySkillDir, homedir);

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) {
    const broken = stat(dest);
    if (broken?.isSymbolicLink()) fs.unlinkSync(dest);
    fs.mkdirSync(dest, { recursive: true });
  } else {
    const realExisting = fs.realpathSync(dest);
    if (!isPackOwnedDir(pack, realExisting)) {
      throw new Error(`同名自定义技能已存在，已跳过覆盖: ${dest}`);
    }
  }

  const realDest = fs.realpathSync(dest);
  for (const [filename, content] of Object.entries(files)) {
    const fp = path.join(realDest, filename);
    if (!fs.existsSync(fp) || fs.readFileSync(fp, "utf8") !== content) {
      fs.writeFileSync(fp, content, "utf8");
    }
  }

  const realDestParent = path.dirname(realDest);
  const linkedIds = [];
  const warnings = [];
  for (const entry of TOOL_CATALOG) {
    if (!entry.meshTarget) continue;
    const parentDir = resolveCatalogParentDir(entry, homedir);
    const skillDir = resolveCatalogSkillDir(entry, homedir);
    const isInstalled =
      fs.existsSync(parentDir) ||
      fs.existsSync(skillDir) ||
      Boolean(entry.engine && detectedEngines?.has?.(entry.engine));
    if (!isInstalled) continue;

    try {
      fs.mkdirSync(skillDir, { recursive: true });
      if (same(skillDir, realDestParent)) {
        linkedIds.push(entry.id);
        continue;
      }
      const link = path.join(skillDir, pack.skillName);
      const linkStat = stat(link);
      if (linkStat?.isSymbolicLink()) {
        if (fs.existsSync(link) && same(link, realDest)) {
          linkedIds.push(entry.id);
          continue;
        }
        if (!fs.existsSync(link)) {
          fs.unlinkSync(link);
        } else {
          continue;
        }
      } else if (linkStat) {
        continue;
      }
      fs.symlinkSync(realDest, link, process.platform === "win32" ? "junction" : "dir");
      linkedIds.push(entry.id);
    } catch (err) {
      warnings.push({ id: entry.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    ok: true,
    id: pack.id,
    skillName: pack.skillName,
    skillPath: realDest,
    linkedIds,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function uninstallSkillPack(packId, { primarySkillDir = "", homedir = os.homedir() } = {}) {
  const pack = getPackById(packId);
  const candidateSkillDirs = new Set([
    path.resolve(primarySkillDir || path.join(homedir, ".agents", "skills")),
    ...TOOL_CATALOG.map((entry) => resolveCatalogSkillDir(entry, homedir)),
  ]);

  const primaryCandidate = resolvePrimaryPackDir(pack, primarySkillDir, homedir);
  let realPrimary = primaryCandidate;
  try {
    if (fs.existsSync(primaryCandidate)) realPrimary = fs.realpathSync(primaryCandidate);
  } catch {}

  let removed = 0;
  for (const skillDir of candidateSkillDirs) {
    const target = path.join(skillDir, pack.skillName);
    const st = stat(target);
    if (!st) continue;
    try {
      if (st.isSymbolicLink()) {
        const broken = !fs.existsSync(target);
        if (broken || same(target, realPrimary) || isPackOwnedDir(pack, fs.realpathSync(target))) {
          fs.unlinkSync(target);
          removed += 1;
        }
      }
    } catch {}
  }

  for (const skillDir of candidateSkillDirs) {
    const target = path.join(skillDir, pack.skillName);
    const st = stat(target);
    if (!st || st.isSymbolicLink()) continue;
    try {
      if (isPackOwnedDir(pack, target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed += 1;
      }
    } catch {}
  }

  return { ok: true, id: pack.id, skillName: pack.skillName, removed };
}

export function syncEnabledSkillPacks({
  enabledPackIds = [],
  primarySkillDir = "",
  homedir = os.homedir(),
  locale = "auto",
  detectedEngines = new Set(),
} = {}) {
  const enabledSet = new Set(Array.isArray(enabledPackIds) ? enabledPackIds : []);
  const errors = [];
  for (const pack of BUILTIN_SKILL_PACKS) {
    if (enabledSet.has(pack.id) || isSkillPackInstalled(pack.id, { primarySkillDir, homedir })) {
      if (enabledSet.has(pack.id)) {
        try {
          installSkillPack(pack.id, { primarySkillDir, homedir, locale, detectedEngines });
        } catch (err) {
          errors.push({ id: pack.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }
  return { ok: errors.length === 0, ...(errors.length > 0 ? { errors } : {}) };
}

export function listSkillPacks({
  primarySkillDir = "",
  homedir = os.homedir(),
  locale = "auto",
  enabledPackIds = [],
} = {}) {
  const localeCode = resolveRuntimeLocale(locale);
  const enabledSet = new Set(Array.isArray(enabledPackIds) ? enabledPackIds : []);
  return BUILTIN_SKILL_PACKS.map((pack) => {
    const copy = pack.i18n[localeCode] || pack.i18n.zh;
    const i18n = Object.fromEntries(
      Object.entries(pack.i18n).map(([code, entry]) => [
        code,
        { title: entry.title, summary: entry.summary },
      ])
    );
    const installed = isSkillPackInstalled(pack.id, { primarySkillDir, homedir });
    return {
      id: pack.id,
      skillName: pack.skillName,
      platformBadge: pack.platformBadge,
      platforms: pack.platforms,
      supported: pack.platforms.includes(process.platform),
      installed,
      enabled: installed || enabledSet.has(pack.id),
      title: copy.title,
      summary: copy.summary,
      i18n,
      skillPath: resolvePrimaryPackDir(pack, primarySkillDir, homedir),
    };
  });
}
