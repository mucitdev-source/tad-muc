import url from "url";

import path from "path";
import fsPromises from "fs/promises";
import electron, { BrowserWindow, IpcMainEvent, ipcRenderer } from "electron";
import { OpenType, OpenFSPath, OpenTad, OpenParams } from "../src/openParams";
const dialog = electron.dialog;
const ipcMain = electron.ipcMain;

import fs from "fs";
import log from "electron-log";
import * as fileExport from "./fileExport";
import { assertTrustedSender, checkTrustedSender } from "./ipcSecurity";
import * as reltab from "reltab";
import {
  DataSourceId,
  DataSourcePath,
  DataSourceProviderName,
  LocalReltabConnection,
  resolvePath,
} from "reltab";
import { dataFileExtensions, isIPFSPath } from "reltab-fs";

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.

let mainWindows: BrowserWindow[] = [];
let openCount = 0;
let baseX = 0;
let baseY = 0;
const POS_OFFSET = 25; // pixel offset of new windows

/*
 * MUC: all per-window maps are keyed by webContents.id (what IPC handlers see
 * as event.sender.id), never BrowserWindow.id: the two differ as soon as any
 * other web contents (DevTools, a second window) has been created.
 */
type InitMap = { [webContentsId: number]: boolean };
const renderInitMap: InitMap = {};

type InitFnQueue = (() => void)[];
type PostInitMap = { [webContentsId: number]: InitFnQueue };
const postInitMap: PostInitMap = {};

// open parameters for each window, fetched by its page via "getOpenParams"
// (upstream passed them on the command line, limited to 32 KB on Windows)
const pendingOpenParams = new Map<number, OpenParams>();

ipcMain.handle("getOpenParams", (event) => {
  assertTrustedSender(event, "getOpenParams");
  // kept until the window closes, so a reload opens the same data again
  return pendingOpenParams.get(event.sender.id) ?? null;
});

const wcIdOf = (win: BrowserWindow): number => win.webContents.id;

function isInitialized(webContentsId: number): boolean {
  return renderInitMap[webContentsId] === true;
}

function markInitialized(windowId: number): void {
  renderInitMap[windowId] = true;
  const queue = postInitMap[windowId];
  if (queue) {
    for (const entry of queue) {
      entry();
    }
    delete postInitMap[windowId];
  }
}

export function runPostInit(win: BrowserWindow, fn: () => void) {
  const wcId = wcIdOf(win);
  if (isInitialized(wcId)) {
    fn();
  } else {
    let queue = postInitMap[wcId];
    if (!queue) {
      queue = [fn];
      postInitMap[wcId] = queue;
    } else {
      queue.push(fn);
    }
  }
}

ipcMain.on("render-init-complete", (event: IpcMainEvent) => {
  if (!checkTrustedSender(event, "render-init-complete")) return;
  markInitialized(event.sender.id);
});

// encode open parameters to pass to render process
// If we're opening a CSV file, we just pass the target path.
// If we're opening a Tad workspace, we read its contents

const encodeFileOpenParams = (targetPath: string): OpenParams => {
  let openParams: OpenParams;

  if (targetPath && path.extname(targetPath).toLowerCase() === ".tad") {
    const fileContents = fs.readFileSync(targetPath, "utf8");
    const openTad: OpenTad = {
      openType: "tad",
      fileContents,
      fileBaseName: path.basename(targetPath),
    };
    openParams = openTad;
  } else {
    let openType: OpenType;
    const openFSPath: OpenFSPath = {
      openType: "fspath",
      path: targetPath,
    };
    openParams = openFSPath;
  }

  return openParams;
};

const create = async (openParams: OpenParams): Promise<BrowserWindow> => {
  let winProps = {
    width: 1280,
    height: 980,
    x: 0,
    y: 0,
    webPreferences: {
      // MUC hardening: no Node.js in the page; sandboxed renderer with an
      // isolated, allow-listed preload bridge (app/preload.js)
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      // no spell-check dictionary downloads from Google's CDN
      spellcheck: false,
      preload: path.join(__dirname, "preload.js"),
    },
  };

  if (openCount > 0) {
    winProps.x = baseX + openCount * POS_OFFSET;
    winProps.y = baseY + openCount * POS_OFFSET;
  }

  const win = new BrowserWindow(winProps);

  if (openCount === 0) {
    // first window:
    const bounds = win.getBounds();
    baseX = bounds.x;
    baseY = bounds.y;
  } // win.targetPath = targetPath

  // captured now: win.webContents is gone once the window is closed
  const wcId = wcIdOf(win);
  pendingOpenParams.set(wcId, openParams);

  const targetUrl = url.format({
    pathname: path.join(__dirname, "index.html"),
    protocol: "file:",
    slashes: true,
  });
  win.loadURL(targetUrl);

  // MUC: upstream opened and closed DevTools here, which created an extra
  // web contents (breaking win.id == webContents.id) and slowed startup.

  // Emitted when the window is closed.
  win.on("closed", function () {
    const idx = mainWindows.indexOf(win);
    if (idx !== -1) {
      mainWindows.splice(idx, 1);
    }
    delete renderInitMap[wcId];
    delete postInitMap[wcId];
    approvedExportPaths.delete(wcId);
    pendingOpenParams.delete(wcId);
    cancelStateRequests(wcId);
  });
  mainWindows.push(win);
  openCount += 1;
  return win;
};

export const createFromDSPath = async (
  dsPath: DataSourcePath
): Promise<BrowserWindow> => {
  const openParams: OpenParams = {
    openType: "dspath",
    dsPath,
  };
  return create(openParams);
};

/**
 * Determines if the path refers to a database file based on its extension.
 * @param fspath
 * @returns providerName string suitable for use in a DataSourceId, or
 * `null` if not a database file.
 */
function isDbFile(fspath: string): DataSourceProviderName | null {
  // MUC: case-insensitive (DATA.DUCKDB); .sqlite is not bundled in this build
  const ext = path.extname(fspath).toLowerCase();
  switch (ext) {
    case ".duckdb":
      return "duckdb";
  }
  return null;
}

export function fileOpenParams(targetPath: string): OpenParams {
  const providerName = isDbFile(targetPath);
  let openParams: OpenParams;
  if (providerName !== null) {
    const sourceId: DataSourceId = {
      providerName,
      resourceId: targetPath,
    };
    const targetDSPath = { sourceId, path: [] };
    openParams = {
      openType: "dspath",
      dsPath: targetDSPath,
    };
  } else {
    openParams = encodeFileOpenParams(targetPath);
  }
  return openParams;
}

export const createFromFile = async (
  targetPath: string
): Promise<BrowserWindow> => {
  let realTargetPath = targetPath;
  if (!isIPFSPath(targetPath)) {
    realTargetPath = await fsPromises.realpath(targetPath);
  }
  const openParams = fileOpenParams(realTargetPath);
  const win = await create(openParams);
  return win;
};

export const openDialog = async (
  dialogType: "openFile" | "openDirectory",
  win?: BrowserWindow
) => {
  const openRet = await dialog.showOpenDialog({
    properties: [dialogType],
    /* weirdly, showOpenDialogSync doesn't seem to respect multiple filters, but does respect a
     * single filter with multiple extensions...
     */
    filters: [
      {
        name: "data files",
        // "gz": Windows dialogs do not match two-part extensions (csv.gz)
        extensions: dataFileExtensions.concat(["gz", "tad", "duckdb"]),
      },
      /*
      {
        name: "Parquet files",
        extensions: ["parquet"],
      },
      {
        name: "TSV files",
        extensions: ["tsv"],
      },
      {
        name: "Tad Workspace files",
        extensions: ["tad"],
      },
      { name: "SQLite files", extensions: ["sqlite"] },
      { name: "DuckDb files", extensions: ["duckdb"] },
      */
    ],
  });
  if (openRet.canceled) {
    return;
  }
  const openPaths = openRet.filePaths;
  if (openPaths && openPaths.length > 0) {
    const filePath = openPaths[0];
    const openParams = fileOpenParams(filePath);
    if (win && !win.isDestroyed() && isInitialized(wcIdOf(win))) {
      win.webContents.send("open-file", {
        openParams,
      });
    } else {
      await createFromFile(filePath);
    }
  }
};

export const newWindow = async (
  win?: BrowserWindow
): Promise<BrowserWindow> => {
  if (win && !win.isDestroyed() && isInitialized(wcIdOf(win))) {
    const appState: any = await getAppState(win);
    const dsPath = appState?.dsPath;
    if (dsPath) {
      return createFromDSPath(dsPath);
    }
  }
  return create({ openType: "empty" });
};

/*
 * Requests to a window's page (serialize app state / filter query).
 * MUC: a request resolves with null when the page answers null (empty
 * window), does not answer within STATE_REQUEST_TIMEOUT_MS, or its window
 * closes -- so callers never hang and entries never leak.
 */
const STATE_REQUEST_TIMEOUT_MS = 10000;
type PendingStateRequest = {
  wcId: number;
  resolve: (contents: any) => void;
  timer: NodeJS.Timeout;
};
let stateRequestId = 100;
const pendingStateRequests = new Map<number, PendingStateRequest>();

const finishStateRequest = (requestId: number, contents: any) => {
  const entry = pendingStateRequests.get(requestId);
  if (!entry) {
    return;
  }
  pendingStateRequests.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(contents);
};

const cancelStateRequests = (wcId: number) => {
  for (const [requestId, entry] of Array.from(pendingStateRequests)) {
    if (entry.wcId === wcId) {
      finishStateRequest(requestId, null);
    }
  }
};

const handleResponse = (event: IpcMainEvent, response: any) => {
  if (!checkTrustedSender(event, "serialize-response")) return;
  const entry = pendingStateRequests.get(response?.requestId);
  if (!entry || entry.wcId !== event.sender.id) {
    log.warn("handleResponse: ignoring response for unknown request");
    return;
  }
  finishStateRequest(response.requestId, response.contents ?? null);
}; // deal with responses from render process for app state request:

ipcMain.on("response-serialize-app-state", handleResponse);
ipcMain.on("response-serialize-filter-query", handleResponse);

const requestFromPage = (win: BrowserWindow, channel: string): Promise<any> =>
  new Promise((resolve) => {
    if (win.isDestroyed()) {
      resolve(null);
      return;
    }
    const requestId = stateRequestId++;
    const wcId = wcIdOf(win);
    const timer = setTimeout(() => {
      log.warn(`${channel}: no answer from window, giving up`);
      finishStateRequest(requestId, null);
    }, STATE_REQUEST_TIMEOUT_MS);
    pendingStateRequests.set(requestId, { wcId, resolve, timer });
    win.webContents.send(channel, { windowId: win.id, requestId });
  });

// app state of a window, or null for an empty window
export const getAppState = async (win: BrowserWindow): Promise<any> =>
  requestFromPage(win, "request-serialize-app-state");

// serialized filter query of a window, or null for an empty window
export const getFilterQuery = async (
  win: BrowserWindow
): Promise<string | null> =>
  requestFromPage(win, "request-serialize-filter-query");

const showNoDataMessage = (win: BrowserWindow, what: string) => {
  dialog.showMessageBoxSync(win, {
    type: "info",
    title: what,
    message: `${what}: there is no data open in this window.`,
    buttons: ["OK"],
  });
};
const TAD_FILE_FORMAT_VERSION = 2;

const serialize = (contents: any): string => {
  const versionedObject = {
    tadFileFormatVersion: TAD_FILE_FORMAT_VERSION,
    contents,
  };
  return JSON.stringify(versionedObject, null, 2);
};

export const saveAsDialog = async () => {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) {
    return;
  }
  const fileContents = await getAppState(win);
  if (fileContents == null) {
    showNoDataMessage(win, "Save Tad Workspace");
    return;
  }
  const saveFilename = dialog.showSaveDialogSync(win, {
    title: "Save Tad Workspace",
    filters: [
      {
        name: "Tad Workspace files",
        extensions: ["tad"],
      },
    ],
  });

  if (!saveFilename) {
    // user cancelled save as...
    return;
  }

  const saveStr = serialize(fileContents);
  fs.writeFile(saveFilename, saveStr, (err) => {
    if (err) {
      dialog.showErrorBox("Error saving file: ", err.toString());
      return;
    }

    log.info("succesfully saved workspace to ", saveFilename);
  });
};

const browseExportPath = async (
  event: IpcMainEvent,
  browseInfo: any
): Promise<void> => {
  if (!checkTrustedSender(event, "browse-export-path")) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) {
    return;
  }
  const { exportFormat } = browseInfo ?? {};
  // MUC: only known formats reach the native dialog's filter
  if (typeof exportFormat !== "string" || !EXPORT_FORMATS.has(exportFormat)) {
    return;
  }

  const fmtFilter = {
    name: EXPORT_FILTER_NAMES[exportFormat],
    extensions: [exportFormat],
  };

  const exportPath = dialog.showSaveDialogSync(win, {
    title: "Export Filtered Data",
    filters: [fmtFilter],
  });
  if (exportPath) {
    // remember the path the user picked in the (trusted) native dialog
    approvedExportPaths.set(win.webContents.id, path.resolve(exportPath));
  }
  win.webContents.send("set-export-path", { exportPath });
};

/*
 * MUC hardening: the export path arrives from the renderer (and can be typed
 * by hand). Only allow csv/parquet/xlsx, require an absolute path whose
 * extension matches the format, and ask the user to confirm in a native
 * dialog unless the path was chosen through the native Save dialog.
 */
const EXPORT_FORMATS = new Set(["csv", "parquet", "xlsx"]);
const EXPORT_FILTER_NAMES: { [fmt: string]: string } = {
  csv: "CSV files",
  parquet: "Parquet files",
  xlsx: "Excel Workbook",
};
const approvedExportPaths = new Map<number, string>();

const checkExportRequest = (
  win: BrowserWindow,
  exportFormat: any,
  exportPath: any
): string | null => {
  if (typeof exportFormat !== "string" || !EXPORT_FORMATS.has(exportFormat)) {
    dialog.showErrorBox("Export", "Unsupported export format.");
    return null;
  }
  if (typeof exportPath !== "string" || !path.isAbsolute(exportPath)) {
    dialog.showErrorBox(
      "Export",
      "Please choose the export location with the Browse button."
    );
    return null;
  }
  const resolved = path.resolve(exportPath);
  if (path.extname(resolved).toLowerCase() !== "." + exportFormat) {
    dialog.showErrorBox(
      "Export",
      `The export file name must end with .${exportFormat}`
    );
    return null;
  }
  if (approvedExportPaths.get(win.webContents.id) !== resolved) {
    const exists = fs.existsSync(resolved);
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      title: "Confirm export",
      message: `Export data to:\n${resolved}${
        exists ? "\n\nThis file already exists and will be overwritten." : ""
      }`,
      buttons: ["Cancel", "Export"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice !== 1) {
      return null;
    }
  }
  return resolved;
};

ipcMain.on("browse-export-path", browseExportPath);

ipcMain.on("export-file", async (event: IpcMainEvent, exportFileReq: any) => {
  if (!checkTrustedSender(event, "export-file")) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) {
    return;
  }
  const { exportFormat, exportPath: requestedPath, parquetExportOptions } =
    exportFileReq ?? {};
  const exportPath = checkExportRequest(win, exportFormat, requestedPath);
  if (exportPath === null) {
    win.webContents.send("close-export-progress-dialog");
    return;
  }
  try {
    const exportReq = await getExportRequest(win);
    if (exportReq == null) {
      win.webContents.send("close-export-progress-dialog");
      showNoDataMessage(win, "Export");
      return;
    }
    const { query, filterRowCount, sourceId } = exportReq;
    await fileExport.exportFile(
      win,
      exportFormat,
      exportPath,
      filterRowCount,
      query,
      parquetExportOptions,
      sourceId
    );
  } catch (err) {
    log.error("export-file: ", err);
    if (!win.isDestroyed()) {
      win.webContents.send("close-export-progress-dialog");
    }
    dialog.showErrorBox(
      "Export",
      "Export failed: " + (err instanceof Error ? err.message : String(err))
    );
  }
});

/*
 * MUC: the filter query and the data source it runs on, from the window's
 * page. Only local data sources (CSV/Parquet folder or a .duckdb file) can
 * be exported. Returns null for an empty window.
 */
type ExportRequest = {
  query: reltab.QueryExp;
  filterRowCount: number;
  sourceId: DataSourceId;
};
const EXPORT_PROVIDERS = new Set(["localfs", "duckdb"]);
const getExportRequest = async (
  win: BrowserWindow
): Promise<ExportRequest | null> => {
  const queryStr = await getFilterQuery(win);
  if (queryStr == null) {
    return null;
  }
  if (typeof queryStr !== "string") {
    throw new Error("invalid export request");
  }
  const req = reltab.deserializeQueryReq(queryStr);
  const { query, filterRowCount, sourceId } = req ?? {};
  if (
    sourceId == null ||
    typeof sourceId !== "object" ||
    !EXPORT_PROVIDERS.has(sourceId.providerName) ||
    typeof sourceId.resourceId !== "string"
  ) {
    throw new Error("this data source cannot be exported");
  }
  if (
    typeof filterRowCount !== "number" ||
    !Number.isFinite(filterRowCount) ||
    filterRowCount < 0
  ) {
    throw new Error("invalid row count in export request");
  }
  return {
    query,
    filterRowCount,
    sourceId: {
      providerName: sourceId.providerName,
      resourceId: sourceId.resourceId,
    },
  };
};

/*
 * Begin the export dialog to export a filtered or unfiltered dataset as
 * either a CSV or Parquet file.
 */
export const beginExport = async (win: BrowserWindow) => {
  try {
    const exportReq = await getExportRequest(win);
    if (exportReq == null) {
      showNoDataMessage(win, "Export");
      return;
    }
    await fileExport.openExportBeginDialog(
      win,
      exportReq.filterRowCount,
      exportReq.query
    );
  } catch (err) {
    log.error("beginExport: ", err);
    dialog.showErrorBox(
      "Export",
      "Export failed: " + (err instanceof Error ? err.message : String(err))
    );
  }
};
