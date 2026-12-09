/**
 * Import Data from Excel (docs/PRD-excel-import.md): types shared by the
 * main process, the worker threads and the wizard page.
 *
 * This file and excelShared.ts contain no Node.js or Electron imports, so the
 * sandboxed wizard page can use them too.
 */

/** One cell as read from a sheet: null = empty / missing. */
export type CellValue = string | null;

/** How a cell value was stored in the workbook. */
export type CellKind =
  | "int"
  | "float"
  | "text"
  | "date"
  | "timestamp"
  | "bool"
  | "error";

/** Per column statistics, collected over every written row of a sheet. */
export interface ColumnTypeStats {
  totalNonNull: number;
  intCount: number;
  floatCount: number;
  textCount: number;
  dateCount: number;
  timestampCount: number;
  boolCount: number;
  leadingZeroCount: number;
  // Excel error values (#N/A, #DIV/0!, ...); also counted in textCount
  errorCount: number;
  // ints (1900 date system) that read as a date serial 1950..2100; also in intCount
  serialDateCount: number;
}

export type OutputType =
  | "VARCHAR"
  | "BIGINT"
  | "DOUBLE"
  | "DATE"
  | "TIMESTAMP"
  | "BOOLEAN";

export interface TypeResolution {
  type: OutputType;
  /** why the column became VARCHAR (empty for other types) */
  reasons: string[];
}

/** A file the user picked; the renderer only ever sees the fileId. */
export interface ExcelFileEntry {
  fileId: string;
  name: string;
  folder: string;
  sizeBytes: number;
}

export interface SkippedFile {
  name: string;
  folder: string;
  reason: string;
}

export interface AddFilesResult {
  files: ExcelFileEntry[];
  skipped: SkippedFile[];
  /** set when the folder walk stopped at the file limit */
  truncated?: boolean;
}

/** Sheet metadata + the first rows, as found by a scan. */
export interface SheetScan {
  sheetName: string;
  /** position in the workbook (0-based) */
  sheetIndex: number;
  hidden: boolean;
  /** <dimension ref="A1:H1000"/>, if present */
  dimensionRef: string | null;
  estimatedRows: number | null;
  /** 1-based */
  detectedHeaderRow: number;
  /** rows 1..n as read (row i of the sheet = rows[i - 1]) */
  rows: CellValue[][];
  /** kind of each cell in rows (same shape), for type prediction */
  kinds: (CellKind | null)[][];
  /** true when the sheet has more rows than `rows` holds */
  truncated: boolean;  /** workbook uses the 1904 date system (Mac) */
  date1904: boolean;
}

export interface WorkbookScan {
  fileId: string;
  fileName: string;
  sheets: SheetScan[];
  error?: string;
}

export interface ImportOptions {
  skipEmptyRows: boolean;
  normalizeHeaders: boolean;
  addSourceColumns: boolean;
}

export const DEFAULT_IMPORT_OPTIONS: ImportOptions = {
  skipEmptyRows: true,
  normalizeHeaders: true,
  addSourceColumns: true,
};

/** A sheet chosen in step 2. */
export interface SheetSelection {
  fileId: string;
  sheetName: string;
  /** 1-based */
  headerRow: number;
}

/** One row of the merged schema (step 3). */
export interface SchemaColumn {
  /** matching key (lower-cased name when normalizeHeaders is on) */
  key: string;
  /** default output name */
  displayName: string;
  /** sheets (as "file / sheet") that have this column */
  presentIn: string[];
  /** sheets that do not have it (their rows get NULL) */
  missingIn: string[];
  predictedType: OutputType;
  predictedReasons: string[];
  /** headers as they appear in the sheets (when they differ) */
  sourceNames: string[];
}

export interface SchemaResult {
  columns: SchemaColumn[];
  sheetCount: number;
  /** labels ("file / sheet") of the selected sheets, in order */
  sheets: string[];
  /** problems that block the import (e.g. no columns) */
  errors: string[];
}

/** Changes the user made in step 3, keyed by SchemaColumn.key. */
export interface ColumnOverride {
  outputName?: string;
  include?: boolean;
}

export interface StartImportRequest {
  selections: SheetSelection[];
  options: ImportOptions;
  overrides: { [key: string]: ColumnOverride };
  outputToken: string;
}

/** Column of one sheet written to its temp CSV. */
export interface SheetColumnPlan {
  /** 0-based column index in the sheet */
  index: number;
  output: string;
}

export interface SheetImportPlan {
  sheetName: string;
  headerRow: number;
  columns: SheetColumnPlan[];
  /** width used for "row is empty" and "cell outside the header" checks */
  width: number;
  csvPath: string;
}

export interface SheetImportResult {
  sheetName: string;
  rowCount: number;
  /** keyed by output column name */
  stats: { [output: string]: ColumnTypeStats };
  /** non-empty cells right of the last header column (not imported) */
  cellsOutsideHeader: number;
  firstCellOutsideHeader: string | null;
  skippedEmptyRows: number;
}

export type ImportPhase = "sheets" | "merge" | "done";

export interface ImportProgress {
  phase: ImportPhase;
  sheetsTotal: number;
  sheetsDone: number;
  rowsDone: number;
  /** rough total from the sheet dimensions, if known */
  rowsEstimated: number | null;
  /** sheets being read (label = "file / sheet", as in SchemaResult.sheets) */
  active: { label: string; file: string; sheet: string; rows: number }[];
  /** sheets already read, in completion order */
  finished: { label: string; rows: number }[];
  elapsedMs: number;
  message?: string;
}

export interface SheetAudit {
  file: string;
  sheet: string;
  headerRow: number;
  rowCount: number;
  skippedEmptyRows: number;
  cellsOutsideHeader: number;
  firstCellOutsideHeader: string | null;
}

export interface ColumnAudit {
  name: string;
  type: OutputType;
  reasons: string[];
  /** "file / sheet" entries that did not have this column */
  missingIn: string[];
}

export interface ImportSummary {
  outputPath: string;
  outputName: string;
  outputSizeBytes: number;
  fileCount: number;
  sheetCount: number;
  totalRows: number;
  durationMs: number;
  sheets: SheetAudit[];
  columns: ColumnAudit[];
}

export type ImportFinished =
  | { status: "ok"; summary: ImportSummary }
  | { status: "cancelled" }
  | { status: "error"; message: string };

/** Audit columns added when ImportOptions.addSourceColumns is on. */
export const SOURCE_FILE_COL = "_source_file";
export const SOURCE_SHEET_COL = "_source_sheet";
export const SOURCE_ROW_COL = "_source_row";
export const SOURCE_COLUMNS = [SOURCE_FILE_COL, SOURCE_SHEET_COL, SOURCE_ROW_COL];

/** Written to the temp CSV (unquoted) for an empty cell. */
export const CSV_NULL_TOKEN = "__TAD_EXCEL_NULL__";

/** Rows kept by a scan (header detection looks at the first 30). */
export const SCAN_ROWS = 100;
export const HEADER_DETECT_ROWS = 30;
export const PREVIEW_ROWS = 15;
/** Highest header row the wizard accepts. */
export const MAX_HEADER_ROW = 10000;
