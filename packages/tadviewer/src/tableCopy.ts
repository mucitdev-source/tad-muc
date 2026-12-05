/**
 * Quick copy: copy the rows currently shown in the grid (after filter, sort,
 * pivot and column visibility) together with a header row, as tab-separated
 * text that pastes straight into Excel.
 *
 * Rows are fetched again from the data source through the regular reltab
 * query path (DataSourceConnection.evalQuery, the same validated query the
 * grid itself uses), never from the rows that happen to be loaded in the
 * PagedDataView. No new IPC channel is involved: the result goes through the
 * existing SimpleClipboard.writeText (in Tad: "clipboard-write-text").
 */
import * as reltab from "reltab";

/**
 * Must match MAX_CLIPBOARD_CHARS in packages/tad-app/app/ipcSecurity.ts.
 * The main process silently drops anything longer, so we check first.
 */
export const CLIPBOARD_MAX_CHARS = 64 * 1024 * 1024;

/** Excel's sheet limit is 1,048,576 rows; one of them is the header row. */
export const EXCEL_MAX_DATA_ROWS = 1048575;

const CHUNK_ROWS = 20000;

export interface CopyColumn {
  id: string;
  displayName: string;
  columnType?: reltab.ColumnType | null;
}

export type CopyTooBigReason = "rows" | "chars";

export type CopyResult =
  | { status: "ok"; rowCount: number; columnCount: number }
  | {
      status: "tooBig";
      reason: CopyTooBigReason;
      rowCount: number;
      estimatedChars?: number;
    }
  | { status: "cancelled" };

export interface CopyProgress {
  rowsDone: number;
  rowCount: number;
}

const ISO_TS_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Raw (unformatted) text for one cell, so that Excel reads numbers as
 * numbers: no thousands separators, no number formatting.
 */
export const rawCellText = (
  val: any,
  columnType?: reltab.ColumnType | null
): string => {
  if (val === null || val === undefined) {
    return "";
  }
  if (val instanceof Date) {
    // DuckDB DATE / TIMESTAMP arrive as UTC-based Date objects when not
    // serialized over IPC; use the same ISO form as the IPC path.
    val = isNaN(val.getTime()) ? "" : val.toISOString();
  }
  if (typeof val === "string") {
    // Dates / timestamps travel over IPC as ISO-8601 strings
    // ("2024-01-31T00:00:00.000Z"). Excel does not recognise that form, so
    // turn it into "2024-01-31" / "2024-01-31 08:15:00".
    const kind = columnType?.kind;
    if (kind === "date" || kind === "timestamp" || kind === "datetime") {
      const m = ISO_TS_RE.exec(val);
      if (m) {
        const [, d, t, frac] = m;
        // MUC: keep a non-zero fraction of a second ("08:15:00.250")
        const fracDigits = frac ? frac.slice(1).replace(/0+$/, "") : "";
        const fracPart = fracDigits ? "." + fracDigits.padEnd(3, "0") : "";
        if (kind === "date") return d;
        if (t === "00:00:00" && !fracPart) return d;
        return `${d} ${t}${fracPart}`;
      }
    }
    return val;
  }
  if (typeof val === "number" || typeof val === "bigint") {
    return val.toString();
  }
  if (typeof val === "boolean") {
    return val ? "TRUE" : "FALSE";
  }
  if (typeof val === "object") {
    // MUC: lists / structs / blobs: never "[object Object]"
    if (columnType && typeof columnType.stringRender === "function") {
      try {
        const s = columnType.stringRender(val);
        if (typeof s === "string" && s !== "[object Object]") return s;
      } catch {
        // fall through to JSON
      }
    }
    try {
      const src = val instanceof Uint8Array ? Array.from(val) : val;
      return (
        JSON.stringify(src, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v
        ) ?? ""
      );
    } catch {
      return String(val);
    }
  }
  return String(val);
};

/**
 * Quote a cell for tab-separated text the way Excel expects: a cell that
 * contains a tab, a line break or a double quote is wrapped in double quotes
 * and its double quotes are doubled. Excel then keeps it in one cell.
 */
export const escapeTsvCell = (s: string): string => {
  if (/[\t\r\n"]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
};

export const tsvRow = (cells: string[]): string =>
  cells.map(escapeTsvCell).join("\t");

export const headerRow = (columns: CopyColumn[]): string =>
  tsvRow(columns.map((c) => c.displayName));

export interface CopyQueryArgs {
  dbc: reltab.DataSourceConnection;
  query: reltab.QueryExp;
  columns: CopyColumn[];
  /** first row (0-based) of the view to copy */
  fromRow: number;
  /** number of rows to copy */
  rowCount: number;
  withHeader: boolean;
  /** Skip the Excel row limit (used for partial selections). */
  ignoreRowLimit?: boolean;
  onProgress?: (p: CopyProgress) => void;
  isCancelled?: () => boolean;
}

/**
 * Fetch rows [fromRow, fromRow + rowCount) of `query` in chunks and build the
 * tab-separated text. Returns either the text or the reason it does not fit.
 */
export const buildTsvFromQuery = async (
  args: CopyQueryArgs
): Promise<
  | { status: "ok"; text: string }
  | { status: "tooBig"; reason: CopyTooBigReason; estimatedChars?: number }
  | { status: "cancelled" }
> => {
  const {
    dbc,
    query,
    columns,
    fromRow,
    rowCount,
    withHeader,
    ignoreRowLimit,
    onProgress,
    isCancelled,
  } = args;

  if (!ignoreRowLimit && rowCount > EXCEL_MAX_DATA_ROWS) {
    return { status: "tooBig", reason: "rows" };
  }

  const lines: string[] = [];
  let totalChars = 0;
  if (withHeader) {
    const h = headerRow(columns);
    lines.push(h);
    totalChars += h.length + 2;
  }

  let done = 0;
  onProgress?.({ rowsDone: 0, rowCount });
  while (done < rowCount) {
    if (isCancelled?.()) {
      return { status: "cancelled" };
    }
    const limit = Math.min(CHUNK_ROWS, rowCount - done);
    const res = await dbc.evalQuery(query, fromRow + done, limit);
    const rows = res.rowData;
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      const cells = columns.map((c) =>
        rawCellText((row as any)[c.id], c.columnType)
      );
      const line = tsvRow(cells);
      lines.push(line);
      totalChars += line.length + 2;
    }
    done += rows.length;

    // After the first chunk, estimate the final size and bail out early
    // instead of fetching a million rows only to find they don't fit.
    if (done === rows.length && done < rowCount) {
      const estimated = Math.round((totalChars / done) * rowCount);
      if (estimated > CLIPBOARD_MAX_CHARS) {
        return { status: "tooBig", reason: "chars", estimatedChars: estimated };
      }
    }
    if (totalChars > CLIPBOARD_MAX_CHARS) {
      return { status: "tooBig", reason: "chars", estimatedChars: totalChars };
    }
    onProgress?.({ rowsDone: done, rowCount });
    // let the UI breathe between chunks
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (isCancelled?.()) {
    return { status: "cancelled" };
  }
  // trailing CRLF so the last row is a complete row when pasted
  return { status: "ok", text: lines.join("\r\n") + "\r\n" };
};
