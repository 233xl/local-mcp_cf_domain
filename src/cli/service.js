import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { entry, home } from "./runtime.js";

export function service(command, t) {
  if (process.platform !== "linux") throw Error(t("Linux systemd required", "需要 Linux systemd", "Linux systemd が必要です"));
  const ctl = (...args) => execFileSync("systemctl", ["--user", ...args], { stdio: "inherit", windowsHide: true });
  ctl("show", "--property=Version");
  const unit = "localmcp-cli.service";
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user");
  const target = path.join(dir, unit);
  const marker = "# Managed by localmcp-cli\n";
  if (fs.existsSync(target) && !fs.readFileSync(target, "utf8").startsWith(marker)) throw Error(target);
  if (command === "service uninstall") {
    if (!fs.existsSync(target)) return;
    ctl("disable", "--now", unit);
    fs.unlinkSync(target);
  } else {
    if (!fs.existsSync(path.join(home, "cli.json"))) throw Error(t("Start LocalMCP once first", "请先启动一次 LocalMCP", "先に LocalMCP を一度起動してください"));
    const quote = value => '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$") + '"';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, marker + "[Unit]\nDescription=LocalMCP CLI\n[Service]\nExecStart=" +
      quote(process.execPath) + " " + quote(entry) + " --resume --foreground\nRestart=on-failure\n[Install]\nWantedBy=default.target\n");
  }
  ctl("daemon-reload");
  if (command === "service install") ctl("enable", unit);
}
