/**
 * Per-column data type overrides (MUC).
 *
 * Column types are guessed by DuckDB when a CSV is opened, so a column of
 * account numbers becomes a number. The user can pick another type for a
 * column in the Columns sidebar. The choice is stored in ViewParams
 * (and so in the .tad file) and applied to the view's base query with
 * TRY_CAST, so every later step (filters, sort, pivot, copy, export) works on
 * the new type. No SQL text is built here: only validated query AST nodes.
 *
 * Values that cannot be converted become empty (NULL) instead of an error.
 */
import * as reltab from "reltab";

export interface ColumnTypeChoice {
  /** the name the user picks and that is stored in .tad files */
  name: string;
  /** DuckDB type the column is converted to */
  castTo: string;
  kind: reltab.ColumnKind;
  description: string;
  /** MUC: text amount with thousands separators (reltab.parseNumberExp) */
  parseStyle?: reltab.NumberStyle;
}

/** picker entry that detects the amount format first; never stored */
export const NOMINAL_AUTO = "NOMINAL (deteksi otomatis)";
export const NOMINAL_ID = "NOMINAL (1.234.567,89)";
export const NOMINAL_EN = "NOMINAL (1,234,567.89)";

// Names as Tad shows them. Tad already shows BIGINT columns as INTEGER and
// DECIMAL columns as DOUBLE, so INTEGER is converted to BIGINT (no 32-bit
// overflow for long account numbers) and DECIMAL to DOUBLE. CHAR, VARCHAR and
// TEXT are the same type in DuckDB. DATETIME is DuckDB's TIMESTAMP.
export const COLUMN_TYPE_CHOICES: ColumnTypeChoice[] = [
  { name: "INTEGER", castTo: "BIGINT", kind: "integer", description: "bilangan bulat" },
  { name: "DECIMAL", castTo: "DOUBLE", kind: "real", description: "bilangan desimal" },
  { name: NOMINAL_ID, castTo: "DOUBLE", kind: "real", parseStyle: "id", description: "format Indonesia: titik ribuan, koma desimal" },
  { name: NOMINAL_EN, castTo: "DOUBLE", kind: "real", parseStyle: "en", description: "format Inggris: koma ribuan, titik desimal" },
  { name: "CHAR", castTo: "VARCHAR", kind: "string", description: "teks" },
  { name: "VARCHAR", castTo: "VARCHAR", kind: "string", description: "teks" },
  { name: "TEXT", castTo: "VARCHAR", kind: "string", description: "teks" },
  { name: "DATE", castTo: "DATE", kind: "timestamp", description: "tanggal (YYYY-MM-DD)" },
  { name: "TIME", castTo: "TIME", kind: "timestamp", description: "jam (HH:MM:SS)" },
  { name: "DATETIME", castTo: "TIMESTAMP", kind: "timestamp", description: "tanggal + jam (YYYY-MM-DD HH:MM:SS)" },
];

// names written by the first version of this feature
const LEGACY_NAMES: { [old: string]: string } = { BIGINT: "INTEGER", DOUBLE: "DECIMAL" };

export const columnTypeChoice = (name: string): ColumnTypeChoice | undefined =>
  COLUMN_TYPE_CHOICES.find((c) => c.name === (LEGACY_NAMES[name] ?? name));

const choiceOf = columnTypeChoice;

export const isColumnTypeChoice = (v: unknown): v is string =>
  typeof v === "string" && choiceOf(v) !== undefined;

export type ColumnTypesMap = { [cid: string]: string };

/** Keep only known type names for columns that exist (e.g. from a .tad file). */
export const sanitizeColumnTypes = (
  types: unknown,
  columns: string[]
): ColumnTypesMap => {
  const out: ColumnTypesMap = {};
  if (types == null || typeof types !== "object" || Array.isArray(types)) {
    return out;
  }
  for (const [cid, t] of Object.entries(types as object)) {
    if (columns.includes(cid) && isColumnTypeChoice(t)) {
      out[cid] = choiceOf(t)!.name;
    }
  }
  return out;
};

const TMP_PREFIX = "_tadtype_";

/** the column converted to the choice (NULL where it cannot be read) */
export const conversionExp = (
  cid: string,
  choice: ColumnTypeChoice
): reltab.ValExp =>
  choice.parseStyle
    ? reltab.parseNumberExp(reltab.col(cid), choice.parseStyle)
    : reltab.cast(
        reltab.col(cid),
        new reltab.ColumnType(choice.castTo, choice.kind),
        true
      );

/** a choice whose conversion can fail (numbers, dates); text never fails */
export const conversionCanFail = (choice: ColumnTypeChoice): boolean =>
  choice.kind !== "string";

export interface ConversionPreview {
  /** non-empty values of the column */
  nonEmpty: number;
  /** of those, values that become empty after the conversion */
  failed: number;
  /** distinct sample values with their converted value */
  samples: { from: string; to: any }[];
  /** distinct values that cannot be converted */
  failedSamples: string[];
}

const PREVIEW_SAMPLES = 10;
/** distinct values read to detect the amount format */
export const DETECT_SAMPLE = 10000;

/** rows where the column holds something (NULL and '' do not count) */
const nonEmptyRows = (
  rawQuery: reltab.QueryExp,
  rawSchema: reltab.Schema,
  cid: string
): reltab.QueryExp => {
  let f = reltab.and().isNotNull(reltab.col(cid));
  if (reltab.colIsString(rawSchema.columnType(cid))) {
    f = f.chainBinRelExp("NEQ", reltab.col(cid), reltab.constVal(""));
  }
  return rawQuery.filter(f);
};

/** distinct non-empty values of a column, as text, for format detection */
export const sampleColumnValues = async (
  dbc: reltab.DataSourceConnection,
  rawQuery: reltab.QueryExp,
  rawSchema: reltab.Schema,
  cid: string,
  limit = DETECT_SAMPLE
): Promise<string[]> => {
  const q = nonEmptyRows(rawQuery, rawSchema, cid).distinct(cid);
  const res = await dbc.evalQuery(q, 0, limit);
  return res.rowData.map((r) => String(r[cid]));
};

/** what the conversion would do, computed before it is applied */
export const previewConversion = async (
  dbc: reltab.DataSourceConnection,
  rawQuery: reltab.QueryExp,
  rawSchema: reltab.Schema,
  cid: string,
  choice: ColumnTypeChoice
): Promise<ConversionPreview> => {
  const allCols = new Set(rawSchema.columns);
  let conv = "_tadconv";
  while (allCols.has(conv)) conv = "_" + conv;
  const base = nonEmptyRows(rawQuery, rawSchema, cid);
  const distinctConv = base
    .distinct(cid)
    .extend(conv, conversionExp(cid, choice));
  const failedQ = distinctConv.filter(reltab.and().isNull(reltab.col(conv)));
  const okRows = base
    .extend(conv, conversionExp(cid, choice))
    .filter(reltab.and().isNotNull(reltab.col(conv)));
  const [nonEmpty, ok, samples, failedSamples] = await Promise.all([
    dbc.rowCount(base),
    dbc.rowCount(okRows),
    dbc.evalQuery(distinctConv, 0, PREVIEW_SAMPLES),
    dbc.evalQuery(failedQ, 0, PREVIEW_SAMPLES),
  ]);
  return {
    nonEmpty,
    failed: nonEmpty - ok,
    samples: samples.rowData.map((r) => ({ from: String(r[cid]), to: r[conv] })),
    failedSamples: failedSamples.rowData.map((r) => String(r[cid])),
  };
};

/**
 * Apply the type overrides to the query read from the file.
 * `queryColumns` are the columns of rawQuery itself (without the "Rec"
 * record-count column that aggtree adds to the schema).
 */
export const applyColumnTypes = (
  rawQuery: reltab.QueryExp,
  queryColumns: string[],
  rawSchema: reltab.Schema,
  types: ColumnTypesMap
): reltab.QueryExp => {
  const targets = queryColumns.filter((c) => types[c] !== undefined);
  if (targets.length === 0) return rawQuery;
  let q = rawQuery;
  // MUC: a prefix that no column of the query already starts with
  const allCols = new Set(queryColumns.concat(rawSchema.columns));
  let prefix = TMP_PREFIX;
  while (Array.from(allCols).some((c) => c.startsWith(prefix))) {
    prefix = "_" + prefix;
  }
  const tmpOf: { [cid: string]: string } = {};
  targets.forEach((cid, i) => {
    const choice = choiceOf(types[cid])!;
    const tmp = prefix + i;
    tmpOf[cid] = tmp;
    q = q.extend(tmp, conversionExp(cid, choice), {
      displayName: rawSchema.displayName(cid),
    });
  });
  q = q.project(queryColumns.map((c) => tmpOf[c] ?? c));
  const cmap: { [tmp: string]: reltab.ColumnMapInfo } = {};
  for (const cid of targets) {
    cmap[tmpOf[cid]] = { id: cid, displayName: rawSchema.displayName(cid) };
  }
  return q.mapColumns(cmap);
};

/** Columns of rawSchema that come from the query (not aggtree's "Rec"). */
export const queryColumnsOf = (
  rawSchema: reltab.Schema,
  showRecordCount: boolean
): string[] =>
  showRecordCount
    ? rawSchema.columns.filter((c) => c !== "Rec")
    : rawSchema.columns.slice();

/**
 * Drop view settings that depend on a column's old type: its filter
 * conditions, aggregate function and number/text format.
 */
export const dropTypeDependentSettings = (
  filterExp: reltab.FilterExp,
  aggMap: { [cid: string]: reltab.AggFn },
  cid: string
): { filterExp: reltab.FilterExp; aggMap: { [cid: string]: reltab.AggFn } } => {
  const refersTo = (e: reltab.SubExp): boolean => {
    if (e instanceof reltab.FilterExp) return e.opArgs.some(refersTo);
    const lhs: any = (e as any).lhs ?? (e as any).arg;
    return lhs != null && lhs.expType === "ColRef" && lhs.colName === cid;
  };
  const args = filterExp.opArgs.filter((a) => !refersTo(a));
  const nextFilter =
    args.length === filterExp.opArgs.length
      ? filterExp
      : new reltab.FilterExp(filterExp.op, args);
  const { [cid]: _dropped, ...nextAgg } = aggMap;
  return { filterExp: nextFilter, aggMap: nextAgg };
};
