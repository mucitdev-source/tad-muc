/**
 * Import Data from Excel: pure helpers (no Node.js / Electron imports) used by
 * the reader, the orchestrator and the wizard page.
 *
 *  - Excel cell references, serial dates and number formats
 *  - per column type statistics and the merged-type rules (PRD 4.3, option 5a:
 *    anything that is not cleanly one type stays VARCHAR, so nothing is lost)
 *  - header detection / normalisation and the merged schema of step 3
 */
import {
  CellKind,
  CellValue,
  ColumnOverride,
  ColumnTypeStats,
  HEADER_DETECT_ROWS,
  ImportOptions,
  ImportSummary,
  OutputType,
  SchemaColumn,
  SchemaResult,
  SOURCE_COLUMNS,
  TypeResolution,
} from "./excelTypes";

// ---------------------------------------------------------------------------
// cell references

/** "A" -> 0, "Z" -> 25, "AA" -> 26; -1 if invalid */
export const colLettersToIndex = (letters: string): number => {
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    const c = letters.charCodeAt(i);
    let v: number;
    if (c >= 65 && c <= 90) v = c - 64;
    else if (c >= 97 && c <= 122) v = c - 96;
    else return -1;
    n = n * 26 + v;
  }
  return n - 1;
};

export const indexToColLetters = (index: number): string => {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const CELL_REF_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;

/** "AA15" -> { col: 26, row: 15 } (row 1-based, col 0-based) */
export const parseCellRef = (
  ref: string
): { col: number; row: number } | null => {
  const m = CELL_REF_RE.exec(ref);
  if (!m) return null;
  const col = colLettersToIndex(m[1]);
  const row = parseInt(m[2], 10);
  if (col < 0 || col > 16383 || row < 1) return null;
  return { col, row };
};

/** "A1:H1000" -> number of rows, or null */
export const rowsInDimension = (ref: string | null): number | null => {
  if (!ref) return null;
  const parts = ref.split(":");
  const a = parseCellRef(parts[0]);
  const b = parts.length > 1 ? parseCellRef(parts[1]) : a;
  if (!a || !b) return null;
  return Math.max(0, b.row - a.row + 1);
};

// ---------------------------------------------------------------------------
// text

/** Excel stores control characters as _xHHHH_ (and a literal "_x" as _x005F_x). */
export const decodeExcelEscapes = (s: string): string =>
  s.indexOf("_x") === -1
    ? s
    : s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      );

// ---------------------------------------------------------------------------
// numbers and dates

const INT64_MAX = "9223372036854775807";
const INT64_MIN_ABS = "9223372036854775808";

/** Is this <v> string an integer that fits a signed 64-bit BIGINT? */
export const isInt64String = (s: string): boolean => {
  if (!/^-?\d+$/.test(s)) return false;
  const neg = s.charCodeAt(0) === 45;
  let digits = neg ? s.slice(1) : s;
  digits = digits.replace(/^0+(?=\d)/, "");
  if (digits.length < 19) return true;
  if (digits.length > 19) return false;
  return digits <= (neg ? INT64_MIN_ABS : INT64_MAX);
};

/** Classify a numeric <v>: "int", "float" or null (not a number). */
export const classifyNumber = (s: string): "int" | "float" | null => {
  if (isInt64String(s)) return "int";
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return null;
  return Number.isFinite(Number(s)) ? "float" : null;
};

export type DateFormatKind = "date" | "timestamp" | "time" | null;

// built-in number formats that show a date and/or a time
const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58,
]);
const BUILTIN_TIMESTAMP_IDS = new Set([22]);
const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56]);

/** Is a custom number format (numFmtId >= 164) a date / time format? */
export const classifyFormatCode = (formatCode: string): DateFormatKind => {
  // first section only (positive numbers)
  let s = formatCode.split(";")[0];
  s = s
    .replace(/"[^"]*"/g, "") // literal text
    .replace(/\\./g, "") // escaped characters
    .replace(/[_*]./g, "") // padding / repeat characters
    .toLowerCase();
  const ampm = /am\/pm|a\/p/.test(s);
  // [h] [mm] [ss] are elapsed time; [red] [$-421] etc. are colours / locales
  const elapsed = /\[(h+|m+|s+)\]/.test(s);
  s = s.replace(/\[[^\]]*\]/g, "");
  if (s.indexOf("@") !== -1 && !/[ymdhs]/.test(s)) return null;
  const hasTime = elapsed || ampm || /[hs]/.test(s);
  const hasDate = /[yd]/.test(s) || (/m/.test(s) && !hasTime);
  if (hasDate && hasTime) return "timestamp";
  if (hasDate) return "date";
  if (hasTime) return "time";
  return null;
};

export const classifyNumFmt = (
  numFmtId: number,
  formatCode: string | undefined
): DateFormatKind => {
  if (BUILTIN_TIMESTAMP_IDS.has(numFmtId)) return "timestamp";
  if (BUILTIN_DATE_IDS.has(numFmtId)) return "date";
  if (BUILTIN_TIME_IDS.has(numFmtId)) return "time";
  if (formatCode != null && numFmtId >= 164) {
    return classifyFormatCode(formatCode);
  }
  if (formatCode != null && numFmtId > 49) {
    // a few files redefine low ids with custom codes
    return classifyFormatCode(formatCode);
  }
  return null;
};

const DAY_MS = 86400000;
const EPOCH_1900_LOW = Date.UTC(1899, 11, 31); // serial 1 = 1900-01-01
const EPOCH_1900 = Date.UTC(1899, 11, 30); // serial 61 = 1900-03-01
const EPOCH_1904 = Date.UTC(1904, 0, 1);
const MAX_SERIAL = 2958466; // 10000-01-01

const pad = (n: number, w = 2) => {
  const s = String(n);
  return s.length >= w ? s : "0".repeat(w - s.length) + s;
};

/**
 * Excel serial number -> ISO text. Returns null when the serial is not a
 * valid date (negative, too large, or the 1900-02-29 that never existed).
 */
export const excelSerialToIso = (
  serial: number,
  date1904: boolean,
  kind: "date" | "timestamp" | "time"
): { text: string; kind: CellKind } | null => {
  if (!Number.isFinite(serial) || serial < 0 || serial >= MAX_SERIAL) {
    return null;
  }
  if (kind === "time" && serial < 1) {
    // time of day only
    const ms = Math.round(serial * DAY_MS);
    if (ms >= DAY_MS) return null;
    const h = Math.floor(ms / 3600000);
    const mi = Math.floor((ms % 3600000) / 60000);
    const se = Math.floor((ms % 60000) / 1000);
    const frac = ms % 1000;
    return {
      text: `${pad(h)}:${pad(mi)}:${pad(se)}${frac ? "." + pad(frac, 3) : ""}`,
      kind: "text",
    };
  }
  let base: number;
  if (date1904) {
    base = EPOCH_1904;
  } else if (serial >= 61) {
    base = EPOCH_1900;
  } else if (serial >= 60) {
    // 1900-02-29: Excel's leap-year bug, not a real date
    return null;
  } else {
    base = EPOCH_1900_LOW;
  }
  const t = base + Math.round(serial * DAY_MS);
  const d = new Date(t);
  const datePart = `${pad(d.getUTCFullYear(), 4)}-${pad(
    d.getUTCMonth() + 1
  )}-${pad(d.getUTCDate())}`;
  if (kind === "date") {
    return { text: datePart, kind: "date" };
  }
  const ms = d.getUTCMilliseconds();
  return {
    text:
      `${datePart} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:` +
      `${pad(d.getUTCSeconds())}${ms ? "." + pad(ms, 3) : ""}`,
    kind: "timestamp",
  };
};

/** <c t="d"> cells hold ISO 8601 text */
export const isoCellToText = (
  v: string
): { text: string; kind: CellKind } | null => {
  const m =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      v.trim()
    );
  if (!m) return null;
  const time = m[2];
  if (!time || /^00:00(:00(\.0+)?)?$/.test(time)) {
    return { text: m[1], kind: "date" };
  }
  return {
    text: `${m[1]} ${time.length === 5 ? time + ":00" : time}`,
    kind: "timestamp",
  };
};

// ---------------------------------------------------------------------------
// type statistics and the merged type (PRD 4.3)

export interface StatsWithEmpty extends ColumnTypeStats {
  emptyTextCount?: number;
}

export const emptyStats = (): StatsWithEmpty => ({
  totalNonNull: 0,
  intCount: 0,
  floatCount: 0,
  textCount: 0,
  dateCount: 0,
  timestampCount: 0,
  boolCount: 0,
  leadingZeroCount: 0,
  errorCount: 0,
  serialDateCount: 0,
  emptyTextCount: 0,
});

const LEADING_ZERO_RE = /^0\d+$/;

// 1950-01-01 .. 2100-12-31 as 1900-system serials: a plain number here in a
// date column is a date typed without a date format (e.g. one sheet of many)
export const SERIAL_DATE_MIN = 18264;
export const SERIAL_DATE_MAX = 73415;

export const addToStats = (
  st: StatsWithEmpty,
  kind: CellKind,
  value: string,
  date1904 = false
): void => {
  st.totalNonNull++;
  switch (kind) {
    case "int": {
      st.intCount++;
      const n = Number(value);
      if (!date1904 && n >= SERIAL_DATE_MIN && n <= SERIAL_DATE_MAX) {
        st.serialDateCount++;
      }
      break;
    }
    case "float":
      st.floatCount++;
      break;
    case "date":
      st.dateCount++;
      break;
    case "timestamp":
      st.timestampCount++;
      break;
    case "bool":
      st.boolCount++;
      break;
    case "error":
      st.errorCount++;
      st.textCount++;
      break;
    default:
      st.textCount++;
      if (value.length === 0) {
        st.emptyTextCount = (st.emptyTextCount ?? 0) + 1;
      } else if (LEADING_ZERO_RE.test(value)) {
        st.leadingZeroCount++;
      }
  }
};

export const mergeStats = (
  into: StatsWithEmpty,
  other: StatsWithEmpty
): StatsWithEmpty => {
  into.totalNonNull += other.totalNonNull;
  into.intCount += other.intCount;
  into.floatCount += other.floatCount;
  into.textCount += other.textCount;
  into.dateCount += other.dateCount;
  into.timestampCount += other.timestampCount;
  into.boolCount += other.boolCount;
  into.leadingZeroCount += other.leadingZeroCount;
  into.errorCount += other.errorCount;
  into.serialDateCount += other.serialDateCount ?? 0;
  into.emptyTextCount = (into.emptyTextCount ?? 0) + (other.emptyTextCount ?? 0);
  return into;
};

/** Reason of a column that holds only text (an expected VARCHAR, not a warning). */
export const PLAIN_TEXT_REASON = "kolom teks";

/** PRD 4.3, option 5a: anything that is not cleanly one type stays VARCHAR. */
export const resolveType = (st: StatsWithEmpty): TypeResolution => {
  if (st.totalNonNull === 0) {
    return { type: "VARCHAR", reasons: ["semua nilai kosong"] };
  }
  const reasons: string[] = [];
  if (st.errorCount > 0) {
    reasons.push(`nilai error Excel (${st.errorCount}x, mis. #N/A)`);
  }
  if (st.leadingZeroCount > 0) {
    reasons.push(`nol di depan (${st.leadingZeroCount}x)`);
  }
  const emptyText = st.emptyTextCount ?? 0;
  if (emptyText > 0) {
    reasons.push(`teks kosong "" (${emptyText}x)`);
  }
  const plainText =
    st.textCount - st.errorCount - st.leadingZeroCount - emptyText;
  const numeric = st.intCount + st.floatCount;
  const temporal = st.dateCount + st.timestampCount;
  if (plainText > 0) {
    reasons.push(
      numeric + temporal + st.boolCount + st.leadingZeroCount > 0
        ? `berisi teks (${plainText}x) di antara angka/tanggal`
        : PLAIN_TEXT_REASON
    );
  }
  if (reasons.length > 0) {
    return { type: "VARCHAR", reasons };
  }
  // dates in some sheets, the same dates as plain serial numbers in others:
  // DATE, the serials are converted when the sheets are merged
  if (
    temporal > 0 &&
    st.boolCount === 0 &&
    st.floatCount === 0 &&
    st.intCount > 0 &&
    st.intCount === (st.serialDateCount ?? 0)
  ) {
    // at least 1/3 real dates: a few dates among many 5-digit numbers
    // (e.g. document numbers) is a number column, kept as text
    if (st.intCount <= 2 * temporal) {
      return { type: st.timestampCount > 0 ? "TIMESTAMP" : "DATE", reasons: [] };
    }
    return {
      type: "VARCHAR",
      reasons: [
        `angka mirip serial tanggal (${st.intCount}x) jauh lebih banyak dari tanggal berformat (${temporal}x)`,
      ],
    };
  }
  const cats = [numeric, temporal, st.boolCount].filter((n) => n > 0).length;
  if (cats > 1) {
    const parts: string[] = [];
    if (numeric) parts.push("angka");
    if (temporal) parts.push("tanggal");
    if (st.boolCount) parts.push("boolean");
    return {
      type: "VARCHAR",
      reasons: [`konflik tipe antar sel/sheet (${parts.join(" + ")})`],
    };
  }
  if (numeric > 0) {
    return { type: st.floatCount > 0 ? "DOUBLE" : "BIGINT", reasons: [] };
  }
  if (temporal > 0) {
    return { type: st.timestampCount > 0 ? "TIMESTAMP" : "DATE", reasons: [] };
  }
  return { type: "BOOLEAN", reasons: [] };
};

// ---------------------------------------------------------------------------
// headers

const isFilled = (v: CellValue): boolean => v != null && v.trim() !== "";

const looksNumeric = (v: string): boolean =>
  classifyNumber(v.trim()) != null;

/**
 * Find the header row in the first rows of a sheet (1-based). A header row
 * has several filled cells (at least 60% of the widest row), mostly text,
 * and mostly distinct; title rows above the table (company name, period)
 * have only one or two cells and are skipped.
 */
export const detectHeaderRow = (
  rows: CellValue[][],
  kinds?: (CellKind | null)[][]
): number => {
  const n = Math.min(rows.length, HEADER_DETECT_ROWS);
  let maxFilled = 0;
  const filled: number[] = [];
  for (let r = 0; r < n; r++) {
    const c = (rows[r] || []).filter(isFilled).length;
    filled.push(c);
    if (c > maxFilled) maxFilled = c;
  }
  if (maxFilled === 0) return 1;
  const minFilled = Math.max(maxFilled === 1 ? 1 : 2, Math.ceil(0.6 * maxFilled));
  for (let r = 0; r < n; r++) {
    if (filled[r] < minFilled) continue;
    const row = rows[r] || [];
    const vals: string[] = [];
    let texty = 0;
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      if (!isFilled(v)) continue;
      vals.push(v!.trim().toLowerCase());
      const k = kinds?.[r]?.[c];
      if ((k == null || k === "text") && !looksNumeric(v!)) texty++;
    }
    const distinct = new Set(vals).size;
    if (texty / vals.length >= 0.6 && distinct / vals.length >= 0.8) {
      return r + 1;
    }
  }
  // no text-like row: take the first of the widest rows
  const first = filled.findIndex((c) => c === maxFilled);
  return first >= 0 ? first + 1 : 1;
};

/** Number of columns of a sheet: the header, plus data seen in the sample. */
export const sheetWidth = (rows: CellValue[][], headerRow: number): number => {
  let width = 0;
  for (let r = headerRow - 1; r < rows.length; r++) {
    const row = rows[r] || [];
    for (let c = row.length - 1; c >= width; c--) {
      if (isFilled(row[c])) {
        width = c + 1;
        break;
      }
    }
  }
  return width;
};

const MAX_COLUMN_NAME = 255;

/** Clean a header cell: collapse whitespace / line breaks and trim. */
export const cleanHeaderText = (v: CellValue): string =>
  v == null
    ? ""
    : v
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_COLUMN_NAME);

/**
 * Column names of one sheet: empty headers become Column_<N> (N = 1-based
 * column number), duplicates (ignoring case: DuckDB column names are
 * case-insensitive) get _2, _3, ..., and the audit column names stay free
 * when they are added.
 */
export const normalizeHeaderNames = (
  headerCells: CellValue[],
  width: number,
  reserveSourceColumns: boolean
): string[] => {
  const used = new Set<string>();
  if (reserveSourceColumns) {
    SOURCE_COLUMNS.forEach((c) => used.add(c));
  }
  const names: string[] = [];
  for (let i = 0; i < width; i++) {
    let base = cleanHeaderText(headerCells[i] ?? null);
    if (base === "") base = `Column_${i + 1}`;
    let name = base;
    let k = 2;
    while (used.has(name.toLowerCase())) {
      name = `${base}_${k++}`;
    }
    used.add(name.toLowerCase());
    names.push(name);
  }
  return names;
};

export const columnKey = (name: string, normalize: boolean): string =>
  normalize ? name.toLowerCase() : name;

// ---------------------------------------------------------------------------
// merged schema (step 3)

export interface SheetSchemaInput {
  label: string;
  names: string[];
  /** sample stats per column (same order as names) */
  sampleStats: StatsWithEmpty[];
}

export const buildSchema = (
  sheets: SheetSchemaInput[],
  options: ImportOptions
): SchemaResult => {
  const byKey = new Map<
    string,
    {
      col: SchemaColumn;
      stats: StatsWithEmpty;
      names: Set<string>;
      present: Set<string>;
    }
  >();
  const order: string[] = [];
  sheets.forEach((sh) => {
    sh.names.forEach((name, i) => {
      const key = columnKey(name, options.normalizeHeaders);
      let e = byKey.get(key);
      if (!e) {
        e = {
          col: {
            key,
            displayName: name,
            presentIn: [],
            missingIn: [],
            predictedType: "VARCHAR",
            predictedReasons: [],
            sourceNames: [],
          },
          stats: emptyStats(),
          names: new Set(),
          present: new Set(),
        };
        byKey.set(key, e);
        order.push(key);
      }
      e.names.add(name);
      e.present.add(sh.label);
      if (sh.sampleStats[i]) mergeStats(e.stats, sh.sampleStats[i]);
    });
  });
  const usedDisplay = new Set<string>();
  if (options.addSourceColumns) SOURCE_COLUMNS.forEach((c) => usedDisplay.add(c));
  const columns = order.map((key) => {
    const e = byKey.get(key)!;
    const col = e.col;
    // default output names must be unique ignoring case
    let name = col.displayName;
    let k = 2;
    while (usedDisplay.has(name.toLowerCase())) {
      name = `${col.displayName}_${k++}`;
    }
    usedDisplay.add(name.toLowerCase());
    col.displayName = name;
    col.presentIn = sheets.filter((s) => e.present.has(s.label)).map((s) => s.label);
    col.missingIn = sheets.filter((s) => !e.present.has(s.label)).map((s) => s.label);
    const res = resolveType(e.stats);
    col.predictedType = res.type;
    col.predictedReasons = res.reasons;
    col.sourceNames = Array.from(e.names);
    return col;
  });
  const errors: string[] = [];
  if (sheets.length === 0) errors.push("Belum ada sheet yang dipilih.");
  else if (columns.length === 0) errors.push("Sheet terpilih tidak memiliki kolom.");
  return { columns, sheetCount: sheets.length, sheets: sheets.map((s) => s.label), errors };
};

export const validateOutputName = (
  name: string,
  options: ImportOptions
): string | null => {
  const n = name.trim();
  if (n === "") return "Nama kolom tidak boleh kosong.";
  if (n.length > MAX_COLUMN_NAME) return `Nama kolom maksimal ${MAX_COLUMN_NAME} karakter.`;
  if (/[\u0000-\u001f\u007f]/.test(n)) return "Nama kolom berisi karakter kontrol.";
  if (options.addSourceColumns && SOURCE_COLUMNS.includes(n.toLowerCase())) {
    return `"${n}" dipakai untuk kolom pelacak.`;
  }
  return null;
};

export interface ImportColumnPlan {
  /** output columns in order (canonical spelling) */
  outputColumns: string[];
  /** key -> canonical output name (only included columns) */
  outputOfKey: Map<string, string>;
  errors: string[];
  /** per key validation messages (for the UI) */
  columnErrors: { [key: string]: string };
}

/**
 * Apply the step 3 edits (renames / exclusions) to the merged schema.
 * Columns renamed to the same name (ignoring case) are merged; that is only
 * refused when one sheet has both of them.
 */
export const planColumns = (
  schema: SchemaResult,
  overrides: { [key: string]: ColumnOverride },
  options: ImportOptions
): ImportColumnPlan => {
  const errors: string[] = [...schema.errors];
  const columnErrors: { [key: string]: string } = {};
  const groups = new Map<string, { name: string; keys: string[] }>();
  const outputColumns: string[] = [];
  const outputOfKey = new Map<string, string>();
  for (const col of schema.columns) {
    const ov = overrides[col.key] || {};
    if (ov.include === false) continue;
    const name = (ov.outputName ?? col.displayName).trim();
    const err = validateOutputName(name, options);
    if (err) {
      columnErrors[col.key] = err;
      continue;
    }
    const lower = name.toLowerCase();
    let g = groups.get(lower);
    if (!g) {
      g = { name, keys: [] };
      groups.set(lower, g);
      outputColumns.push(name);
    }
    for (const otherKey of g.keys) {
      const other = schema.columns.find((c) => c.key === otherKey)!;
      const both = col.presentIn.filter((s) => other.presentIn.includes(s));
      if (both.length > 0) {
        columnErrors[col.key] =
          `"${other.displayName}" dan "${col.displayName}" sama-sama ada di ${both[0]}` +
          (both.length > 1 ? ` (+${both.length - 1} sheet)` : "") +
          `; tidak bisa digabung ke "${name}".`;
      }
    }
    if (columnErrors[col.key]) continue;
    g.keys.push(col.key);
    outputOfKey.set(col.key, g.name);
  }
  const nErr = Object.keys(columnErrors).length;
  if (nErr > 0) errors.push(`${nErr} kolom perlu diperbaiki.`);
  if (outputColumns.length === 0 && schema.columns.length > 0) {
    errors.push("Pilih minimal satu kolom.");
  }
  // drop groups whose every key failed
  const finalCols = outputColumns.filter((n) =>
    Array.from(outputOfKey.values()).includes(n)
  );
  return { outputColumns: finalCols, outputOfKey, errors, columnErrors };
};

/** Sample stats per column from scanned rows (rows after the header). */
export const sampleStatsFor = (
  rows: CellValue[][],
  kinds: (CellKind | null)[][],
  headerRow: number,
  width: number,
  date1904 = false
): StatsWithEmpty[] => {
  const stats: StatsWithEmpty[] = [];
  for (let c = 0; c < width; c++) stats.push(emptyStats());
  for (let r = headerRow; r < rows.length; r++) {
    const row = rows[r] || [];
    const krow = kinds[r] || [];
    for (let c = 0; c < width; c++) {
      const v = row[c];
      if (v == null) continue;
      addToStats(stats[c], (krow[c] ?? "text") as CellKind, v, date1904);
    }
  }
  return stats;
};

export const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

/** Plain-text audit summary (for "Salin Ringkasan"). */
export const summaryText = (s: ImportSummary): string => {
  const lines: string[] = [];
  lines.push("Ringkasan Import Excel - Tad MUC");
  lines.push(`Output       : ${s.outputPath}`);
  lines.push(`Ukuran       : ${s.outputSizeBytes.toLocaleString("id-ID")} byte`);
  lines.push(`File / sheet : ${s.fileCount} file, ${s.sheetCount} sheet`);
  lines.push(`Total baris  : ${s.totalRows.toLocaleString("id-ID")}`);
  lines.push(`Durasi       : ${(s.durationMs / 1000).toFixed(1)} detik`);
  lines.push("");
  lines.push("File\tSheet\tBaris header\tJumlah baris\tBaris kosong dilewati\tSel di luar header");
  s.sheets.forEach((r) =>
    lines.push(
      [r.file, r.sheet, r.headerRow, r.rowCount, r.skippedEmptyRows,
        r.cellsOutsideHeader ? `${r.cellsOutsideHeader} (mulai ${r.firstCellOutsideHeader})` : 0].join("\t")
    )
  );
  lines.push("");
  lines.push("Kolom\tTipe\tCatatan\tTidak ada di");
  s.columns.forEach((c) =>
    lines.push([c.name, c.type, c.reasons.join("; "), c.missingIn.join("; ")].join("\t"))
  );
  return lines.join("\r\n");
};
