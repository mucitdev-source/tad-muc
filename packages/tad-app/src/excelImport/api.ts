/**
 * Typed access to window.tadExcelImport (app/excelImportPreload.js).
 * The page never handles file paths: files are fileIds, the output file is an
 * outputToken, both handed out by the main process.
 */
import type {
  AddFilesResult,
  ImportFinished,
  ImportOptions,
  ImportProgress,
  SchemaResult,
  SheetScan,
  SheetSelection,
  StartImportRequest,
} from "../../app/excel/excelTypes";

export interface PageWorkbookScan {
  fileId: string;
  fileName: string;
  sheets: SheetScan[];
  error?: string;
}

export interface OutputChoice {
  outputToken: string;
  name: string;
  folder: string;
}

interface Bridge {
  invoke(channel: string, ...args: any[]): Promise<any>;
  on(channel: string, listener: (...args: any[]) => void): () => void;
  writeClipboardText(text: string): void;
}

const bridge = (): Bridge => {
  const b = (window as any).tadExcelImport as Bridge | undefined;
  if (!b) throw new Error("tadExcelImport bridge missing");
  return b;
};

/** Error text without Electron's "Error invoking remote method ..." prefix. */
export const errorText = (e: unknown): string => {
  const msg = String((e as any)?.message ?? e);
  const m = msg.match(/^Error invoking remote method '[^']*': (?:Error: )?([\s\S]*)$/);
  return m ? m[1] : msg;
};

export const api = {
  addFiles: (): Promise<AddFilesResult> => bridge().invoke("excelImport:addFiles"),
  addFolder: (includeSubfolders: boolean): Promise<AddFilesResult> =>
    bridge().invoke("excelImport:addFolder", includeSubfolders),
  removeFile: (fileId: string): Promise<boolean> => bridge().invoke("excelImport:removeFile", fileId),
  clearFiles: (): Promise<boolean> => bridge().invoke("excelImport:clearFiles"),
  scan: (): Promise<PageWorkbookScan[]> => bridge().invoke("excelImport:scan"),
  preview: (fileId: string, sheetName: string, headerRow: number): Promise<SheetScan> =>
    bridge().invoke("excelImport:preview", fileId, sheetName, headerRow),
  buildSchema: (selections: SheetSelection[], options: ImportOptions): Promise<SchemaResult> =>
    bridge().invoke("excelImport:buildSchema", { selections, options }),
  chooseOutput: (): Promise<OutputChoice | null> => bridge().invoke("excelImport:chooseOutput"),
  start: (req: StartImportRequest): Promise<boolean> => bridge().invoke("excelImport:start", req),
  cancel: (): Promise<boolean> => bridge().invoke("excelImport:cancel"),
  openResult: (): Promise<boolean> => bridge().invoke("excelImport:openResult"),
  onScanProgress: (l: (p: { done: number; total: number }) => void) =>
    bridge().on("excelImport:scanProgress", l),
  onProgress: (l: (p: ImportProgress) => void) => bridge().on("excelImport:progress", l),
  onFinished: (l: (f: ImportFinished) => void) => bridge().on("excelImport:finished", l),
  copyText: (text: string) => bridge().writeClipboardText(text),
};
