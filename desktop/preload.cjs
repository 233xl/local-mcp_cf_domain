"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mcpDesktop", {
  platform: process.platform,
  arch: process.arch,
  invoke: (action, payload) => ipcRenderer.invoke("mcp-desktop:invoke", action, payload),
  cancelUpdateDownload: () => ipcRenderer.invoke("mcp-desktop:invoke", "cancelUpdateDownload"),
  getTailscaleFunnelStatus: () => ipcRenderer.invoke("mcp-desktop:invoke", "getTailscaleFunnelStatus"),
  installTailscaleFunnel: (payload) => ipcRenderer.invoke("mcp-desktop:invoke", "installTailscaleFunnel", payload),
  removeTailscaleFunnel: (payload) => ipcRenderer.invoke("mcp-desktop:invoke", "removeTailscaleFunnel", payload),
  recheckTailscaleFunnel: () => ipcRenderer.invoke("mcp-desktop:invoke", "recheckTailscaleFunnel"),
  cancelTailscaleFunnelSetup: () => ipcRenderer.invoke("mcp-desktop:invoke", "cancelTailscaleFunnelSetup"),
  onState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on("mcp-desktop:state", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:state", handler);
  },
  onAuditEvent: (callback) => {
    const handler = (_event, entry) => callback(entry);
    ipcRenderer.on("mcp-desktop:audit-event", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:audit-event", handler);
  },
  onLogLine: (callback) => {
    const handler = (_event, entry) => callback(entry);
    ipcRenderer.on("mcp-desktop:log-line", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:log-line", handler);
  },
  onUsage: (callback) => {
    const handler = (_event, usage) => callback(usage);
    ipcRenderer.on("mcp-desktop:usage", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:usage", handler);
  },
  onWindowActivity: (callback) => {
    const handler = (_event, activity) => callback(activity);
    ipcRenderer.on("mcp-desktop:window-activity", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:window-activity", handler);
  },
  onToast: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("mcp-desktop:toast", handler);
    return () => ipcRenderer.removeListener("mcp-desktop:toast", handler);
  },
});
