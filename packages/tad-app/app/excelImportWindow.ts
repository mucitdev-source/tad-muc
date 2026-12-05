/**
 * Import Data from Excel: wizard window and its IPC handlers.
 *
 * Security (MUC-HARDENING.md H17-H22 and docs/PRD-excel-import.md section 5):
 *  - the wizard is a sandboxed, context-isolated page without Node.js; its
 *    preload exposes only window.tadExcelImport with allow-listed channels
 *  - every handler checks assertTrustedSender() AND that the message comes
 *    from the wizard window itself
 *  - the page never sends file paths: input files are known by the fileId
 *    the main process gave them when the user picked them in a dialog, and
 *    the output file by the outputToken of the save dialog
 *  - .xlsx files are parsed only in worker threads and only read
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import url from "url";
import electron, { BrowserWindow, dialog, ipcMain, IpcMainInvokeEvent } from "electron";
import log from "electron-log";
import { assertTrustedSender } from "./ipcSecurity";
import * as appWindow from "./appWindow";
import {
  bundleWorkerFactory,
  ensureHeaderRows,
  FileRef,
  ImportCancelled,
  runImport,
  scanFiles,
  schemaFor,
  WorkerPool,
} from "./excel/excelImportOrchestrator";
import {
  AddFilesResult,
  ColumnOverride,
  ExcelFileEntry,
  ImportFinished,
  ImportOptions,
  MAX_HEADER_ROW,
  SheetScan,
  SheetSelection,
  SkippedFile,
  WorkbookScan,
} from "./excel/excelTypes";

interface PickedFile extends FileRef {
  folder: string;
  sizeBytes: number;
}

let win: BrowserWindow | null = null;
let pool: WorkerPool | null = null;
const files = new Map<string, PickedFile>();
const scans = new Map<string, WorkbookScan>();
const outputs = new Map<string, string>();
let job: { cancelled: boolean } | null = null;
let lastOutputPath: string | null = null;

const MAX_FILES = 2000;
const MAX_WALK_ENTRIES = 50000;
const MAX_WALK_DEPTH = 12;

const getPool = (): WorkerPool => {
  if (!pool) {
    pool = new WorkerPool(bundleWorkerFactory(path.join(__dirname, "excelWorker.bundle.js")));
  }
  return pool;
};

const resetSession = () => {
  files.clear();
  scans.clear();
  outputs.clear();
  lastOutputPath = null;
};

/** Only the wizard window may use the wizard channels. */
const assertWizard = (event: IpcMainInvokeEvent, channel: string) => {
  assertTrustedSender(event, channel);
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    log.warn(`blocked IPC "${channel}": not sent by the Excel import window`);
    throw new Error("IPC sender not allowed");
  }
};

const send = (channel: string, payload: any) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

const newId = () => crypto.randomBytes(12).toString("hex");

const entryOf = (f: PickedFile): ExcelFileEntry => ({
  fileId: f.fileId,
  name: f.name,
  folder: f.folder,
  sizeBytes: f.sizeBytes,
});

const UNSUPPORTED: { [ext: string]: string } = {
  ".xls": "format .xls (Excel 97-2003) belum didukung; simpan ulang sebagai .xlsx",
  ".xlsb": "format .xlsb (biner) belum didukung; simpan ulang sebagai .xlsx",
  ".xlsm": "format .xlsm belum didukung; simpan ulang sebagai .xlsx",
};

/** Add picked paths; returns the newly added files and the skipped ones. */
const addPaths = async (paths: string[], result: AddFilesResult) => {
  const known = new Set(Array.from(files.values()).map((f) => path.resolve(f.path).toLowerCase()));
  for (const p of paths) {
    const name = path.basename(p);
    const folder = path.dirname(p);
    const ext = path.extname(name).toLowerCase();
    if (name.startsWith("~$")) {
      result.skipped.push({ name, folder, reason: "file sementara Excel (~$), dilewati" });
      continue;
    }
    if (ext !== ".xlsx") {
      if (UNSUPPORTED[ext]) result.skipped.push({ name, folder, reason: UNSUPPORTED[ext] });
      continue;
    }
    const key = path.resolve(p).toLowerCase();
    if (known.has(key)) continue;
    if (files.size >= MAX_FILES) {
      result.truncated = true;
      break;
    }
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(p);
    } catch (e) {
      result.skipped.push({ name, folder, reason: "tidak bisa dibaca" });
      continue;
    }
    if (!st.isFile()) continue;
    const f: PickedFile = { fileId: newId(), path: p, name, folder, sizeBytes: st.size };
    files.set(f.fileId, f);
    known.add(key);
    result.files.push(entryOf(f));
  }
};

const walkFolder = async (root: string, recursive: boolean, out: string[], skipped: SkippedFile[]) => {
  let visited = 0;
  const walk = async (dir: string, depth: number) => {
    let list: fs.Dirent[];
    try {
      list = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      skipped.push({ name: path.basename(dir), folder: path.dirname(dir), reason: "folder tidak bisa dibaca" });
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const d of list) {
      if (++visited > MAX_WALK_ENTRIES || out.length >= MAX_FILES) return;
      const p = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue; // no link following
      if (d.isDirectory()) {
        if (recursive && depth < MAX_WALK_DEPTH) await walk(p, depth + 1);
      } else if (d.isFile()) {
        if (/\.(xlsx|xls|xlsb|xlsm)$/i.test(d.name)) out.push(p);
      }
    }
  };
  await walk(root, 0);
};

// ---- input validation (everything from the page is untrusted) ----

const asBool = (v: unknown, dflt: boolean) => (typeof v === "boolean" ? v : dflt);

const parseOptions = (o: any): ImportOptions => ({
  skipEmptyRows: asBool(o?.skipEmptyRows, true),
  normalizeHeaders: asBool(o?.normalizeHeaders, true),
  addSourceColumns: asBool(o?.addSourceColumns, true),
});

const parseSelections = (raw: unknown): SheetSelection[] => {
  if (!Array.isArray(raw) || raw.length > 10000) throw new Error("pilihan sheet tidak valid");
  return raw.map((s: any) => {
    if (!s || typeof s.fileId !== "string" || typeof s.sheetName !== "string") {
      throw new Error("pilihan sheet tidak valid");
    }
    const file = files.get(s.fileId);
    const scan = scans.get(s.fileId);
    if (!file || !scan) throw new Error("file tidak dikenal; pindai ulang");
    if (!scan.sheets.some((sh) => sh.sheetName === s.sheetName)) {
      throw new Error(`sheet "${s.sheetName}" tidak ada di ${file.name}`);
    }
    const hr = Number(s.headerRow);
    if (!Number.isInteger(hr) || hr < 1 || hr > MAX_HEADER_ROW) {
      throw new Error(`baris header untuk "${s.sheetName}" harus 1-${MAX_HEADER_ROW}`);
    }
    return { fileId: s.fileId, sheetName: s.sheetName, headerRow: hr };
  });
};

const parseOverrides = (raw: unknown): { [k: string]: ColumnOverride } => {
  const out: { [k: string]: ColumnOverride } = Object.create(null);
  if (raw == null || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as any)) {
    if (typeof k !== "string" || k.length > 1000 || v == null || typeof v !== "object") continue;
    const o: ColumnOverride = {};
    if (typeof (v as any).outputName === "string") o.outputName = (v as any).outputName.slice(0, 1000);
    if (typeof (v as any).include === "boolean") o.include = (v as any).include;
    out[k] = o;
  }
  return out;
};

/** The page gets the scanned rows but not the per-cell kinds. */
const scanForPage = (s: WorkbookScan) => ({
  fileId: s.fileId,
  fileName: s.fileName,
  error: s.error,
  sheets: s.sheets.map((sh: SheetScan) => ({ ...sh, kinds: [] })),
});

const ensureSelectionRows = async (selections: SheetSelection[]) => {
  for (const sel of selections) {
    const file = files.get(sel.fileId)!;
    const scan = scans.get(sel.fileId)!;
    await ensureHeaderRows(getPool(), file, scan, sel.sheetName, sel.headerRow);
  }
};

let handlersRegistered = false;

export const registerExcelImportHandlers = () => {
  if (handlersRegistered) return;
  handlersRegistered = true;

  ipcMain.handle("excelImport:addFiles", async (event) => {
    assertWizard(event, "excelImport:addFiles");
    const res = await dialog.showOpenDialog(win!, {
      title: "Tambah File Excel",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Excel Workbook (*.xlsx)", extensions: ["xlsx"] },
        { name: "Semua file Excel", extensions: ["xlsx", "xls", "xlsb", "xlsm"] },
      ],
    });
    const result: AddFilesResult = { files: [], skipped: [] };
    if (!res.canceled) await addPaths(res.filePaths, result);
    return result;
  });

  ipcMain.handle("excelImport:addFolder", async (event, includeSubfolders: unknown) => {
    assertWizard(event, "excelImport:addFolder");
    const res = await dialog.showOpenDialog(win!, {
      title: "Tambah Folder",
      properties: ["openDirectory"],
    });
    const result: AddFilesResult = { files: [], skipped: [] };
    if (res.canceled || res.filePaths.length === 0) return result;
    const found: string[] = [];
    await walkFolder(res.filePaths[0], includeSubfolders === true, found, result.skipped);
    await addPaths(found, result);
    return result;
  });

  ipcMain.handle("excelImport:removeFile", (event, fileId: unknown) => {
    assertWizard(event, "excelImport:removeFile");
    if (typeof fileId === "string") {
      files.delete(fileId);
      scans.delete(fileId);
    }
    return true;
  });

  ipcMain.handle("excelImport:clearFiles", (event) => {
    assertWizard(event, "excelImport:clearFiles");
    files.clear();
    scans.clear();
    return true;
  });

  ipcMain.handle("excelImport:scan", async (event) => {
    assertWizard(event, "excelImport:scan");
    const todo = Array.from(files.values()).filter((f) => !scans.has(f.fileId));
    const res = await scanFiles(getPool(), todo, (done, total) =>
      send("excelImport:scanProgress", { done, total })
    );
    res.forEach((s) => {
      if (files.has(s.fileId)) scans.set(s.fileId, s);
    });
    return Array.from(files.keys())
      .map((id) => scans.get(id))
      .filter((s): s is WorkbookScan => s != null)
      .map(scanForPage);
  });

  ipcMain.handle("excelImport:preview", async (event, fileId: unknown, sheetName: unknown, headerRow: unknown) => {
    assertWizard(event, "excelImport:preview");
    const [sel] = parseSelections([{ fileId, sheetName, headerRow }]);
    const sh = await ensureHeaderRows(getPool(), files.get(sel.fileId)!, scans.get(sel.fileId)!, sel.sheetName, sel.headerRow);
    return { ...sh, kinds: [] };
  });

  ipcMain.handle("excelImport:buildSchema", async (event, req: any) => {
    assertWizard(event, "excelImport:buildSchema");
    const selections = parseSelections(req?.selections);
    const options = parseOptions(req?.options);
    await ensureSelectionRows(selections);
    return schemaFor(selections, files, scans, options);
  });

  ipcMain.handle("excelImport:chooseOutput", async (event) => {
    assertWizard(event, "excelImport:chooseOutput");
    const first = files.values().next().value as PickedFile | undefined;
    const res = await dialog.showSaveDialog(win!, {
      title: "Simpan hasil gabungan",
      defaultPath: first
        ? path.join(first.folder, path.parse(first.name).name + "_gabungan.parquet")
        : "gabungan.parquet",
      filters: [{ name: "Parquet files (*.parquet)", extensions: ["parquet"] }],
      properties: ["showOverwriteConfirmation"],
    });
    if (res.canceled || !res.filePath) return null;
    let out = res.filePath;
    if (path.extname(out).toLowerCase() !== ".parquet") out += ".parquet";
    const token = newId();
    outputs.clear();
    outputs.set(token, out);
    return { outputToken: token, name: path.basename(out), folder: path.dirname(out) };
  });

  ipcMain.handle("excelImport:start", async (event, req: any) => {
    assertWizard(event, "excelImport:start");
    if (job) throw new Error("Import sedang berjalan.");
    const selections = parseSelections(req?.selections);
    const options = parseOptions(req?.options);
    const overrides = parseOverrides(req?.overrides);
    const outputPath = typeof req?.outputToken === "string" ? outputs.get(req.outputToken) : undefined;
    if (!outputPath) throw new Error("Pilih file output .parquet terlebih dulu.");
    const inputPaths = new Set(selections.map((s) => path.resolve(files.get(s.fileId)!.path).toLowerCase()));
    if (inputPaths.has(path.resolve(outputPath).toLowerCase())) {
      throw new Error("File output tidak boleh sama dengan file input.");
    }
    await ensureSelectionRows(selections);
    const myJob = { cancelled: false };
    job = myJob;
    lastOutputPath = null;
    const p = getPool();
    runImport(
      p,
      { files, scans, selections, options, overrides, outputPath },
      {
        onProgress: (prog) => send("excelImport:progress", prog),
        isCancelled: () => myJob.cancelled,
      }
    )
      .then((summary) => {
        lastOutputPath = summary.outputPath;
        const fin: ImportFinished = { status: "ok", summary };
        send("excelImport:finished", fin);
      })
      .catch((e) => {
        const fin: ImportFinished =
          e instanceof ImportCancelled || myJob.cancelled
            ? { status: "cancelled" }
            : { status: "error", message: String(e?.message ?? e) };
        if (fin.status === "error") log.error("excel import failed: ", e);
        send("excelImport:finished", fin);
      })
      .finally(() => {
        if (job === myJob) job = null;
      });
    return true;
  });

  ipcMain.handle("excelImport:cancel", (event) => {
    assertWizard(event, "excelImport:cancel");
    if (job) {
      job.cancelled = true;
      pool?.cancel();
    }
    return true;
  });

  ipcMain.handle("excelImport:openResult", async (event) => {
    assertWizard(event, "excelImport:openResult");
    if (!lastOutputPath) throw new Error("Belum ada hasil import.");
    await appWindow.createFromFile(lastOutputPath);
    return true;
  });
};

export const showExcelImport = () => {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
    return;
  }
  registerExcelImportHandlers();
  resetSession();
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Import Data from Excel - Tad",
    webPreferences: {
      // MUC hardening: same isolation as the main window
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      preload: path.join(__dirname, "excelImportPreload.js"),
    },
  });
  win.setMenuBarVisibility(false);
  win.loadURL(
    url.format({
      pathname: path.join(__dirname, "excel-import.html"),
      protocol: "file:",
      slashes: true,
    })
  );
  win.on("close", (e) => {
    if (job && win) {
      const choice = dialog.showMessageBoxSync(win, {
        type: "question",
        buttons: ["Batalkan import & tutup", "Lanjutkan import"],
        defaultId: 1,
        cancelId: 1,
        message: "Import masih berjalan.",
        detail: "Menutup jendela ini akan membatalkan import dan menghapus berkas sementara.",
      });
      if (choice !== 0) {
        e.preventDefault();
        return;
      }
      job.cancelled = true;
    }
  });
  win.on("closed", () => {
    win = null;
    const p = pool;
    pool = null;
    if (p) p.destroy().catch(() => undefined);
    resetSession();
  });
};
