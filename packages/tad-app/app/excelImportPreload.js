/*
 * Preload script for the "Import Data from Excel" wizard window.
 *
 * MUC hardening: sandboxed, contextIsolation on, no Node.js in the page.
 * The page gets only window.tadExcelImport with the allow-listed channels
 * below. It never sends file paths (only fileId / outputToken values handed
 * out by the main process), and listeners never receive the IPC event.
 */
const { contextBridge, ipcRenderer } = require("electron");

const INVOKE_CHANNELS = new Set([
  "excelImport:addFiles",
  "excelImport:addFolder",
  "excelImport:removeFile",
  "excelImport:clearFiles",
  "excelImport:scan",
  "excelImport:preview",
  "excelImport:buildSchema",
  "excelImport:chooseOutput",
  "excelImport:start",
  "excelImport:cancel",
  "excelImport:openResult",
]);

const RECEIVE_CHANNELS = new Set([
  "excelImport:scanProgress",
  "excelImport:progress",
  "excelImport:finished",
]);

contextBridge.exposeInMainWorld("tadExcelImport", {
  invoke: (channel, ...args) => {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error("IPC channel not allowed: " + channel));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (channel, listener) => {
    if (!RECEIVE_CHANNELS.has(channel)) {
      throw new Error("IPC channel not allowed: " + channel);
    }
    const wrapped = (_event, ...args) => listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  // "Salin Ringkasan": the existing, size-checked clipboard channel
  writeClipboardText: (text) => {
    ipcRenderer.send("clipboard-write-text", String(text));
  },
});
