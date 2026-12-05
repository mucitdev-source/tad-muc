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
}

// Names as Tad shows them. Tad already shows BIGINT columns as INTEGER and
// DECIMAL columns as DOUBLE, so INTEGER is converted to BIGINT (no 32-bit
// overflow for long account numbers) and DECIMAL to DOUBLE. CHAR, VARCHAR and
// TEXT are the same type in DuckDB. DATETIME is DuckDB's TIMESTAMP.
export const COLUMN_TYPE_CHOICES: ColumnTypeChoice[] = [
  { name: "INTEGER", castTo: "BIGINT", kind: "integer", description: "bilangan bulat" },
  { name: "DECIMAL", castTo: "DOUBLE", kind: "real", description: "bilangan desimal" },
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
    const ct = new reltab.ColumnType(choice.castTo, choice.kind);
    q = q.extend(tmp, reltab.cast(reltab.col(cid), ct, true), {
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
