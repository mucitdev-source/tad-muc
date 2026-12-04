/**
 * Per-column filters (Excel AutoFilter style) on top of the existing
 * FilterExp. A column filter is simply the set of top-level conditions of
 * viewParams.filterExp that refer to that column; conditions of different
 * columns are combined with AND, as in Excel. Nothing here builds SQL: every
 * condition is a BinRelExp / UnaryRelExp / FilterExp with constant values, so
 * it goes through the same query validator (H8) as the sidebar filter.
 */
import * as reltab from "reltab";
import {
  BinRelExp,
  BinRelOp,
  FilterExp,
  RelExp,
  SubExp,
  UnaryRelExp,
} from "reltab";

const { col, constVal } = reltab;

/** The column a condition refers to, or null if it mixes columns. */
export const subExpColumn = (sub: SubExp): string | null => {
  if (sub.expType === "FilterExp") {
    let c: string | null = null;
    for (const a of sub.opArgs) {
      const ac = subExpColumn(a);
      if (ac === null || (c !== null && ac !== c)) return null;
      c = ac;
    }
    return c;
  }
  const arg = sub.expType === "BinRelExp" ? sub.lhs : sub.arg;
  return arg.expType === "ColRef" ? arg.colName : null;
};

/**
 * Column filters can only be added when the overall filter is a conjunction
 * (AND). A sidebar filter "Any Of (OR)" with several rows is left alone.
 */
export const canUseColumnFilters = (fe: FilterExp | null): boolean =>
  fe == null || fe.op === "AND" || fe.opArgs.length <= 1;

export const getColumnFilter = (
  fe: FilterExp | null,
  colId: string
): SubExp[] => {
  if (fe == null || !canUseColumnFilters(fe)) return [];
  return fe.opArgs.filter((a) => subExpColumn(a) === colId);
};

/** Columns that currently have at least one condition. */
export const filteredColumns = (fe: FilterExp | null): Set<string> => {
  const ret = new Set<string>();
  if (fe == null) return ret;
  for (const a of fe.opArgs) {
    const c = subExpColumn(a);
    if (c !== null) ret.add(c);
  }
  return ret;
};

/**
 * Replace the conditions on `colId` with `subs` (null / [] clears them).
 * Conditions on other columns are kept; the result is an AND.
 */
export const setColumnFilter = (
  fe: FilterExp | null,
  colId: string,
  subs: SubExp[] | null
): FilterExp => {
  const base = fe ?? new FilterExp();
  if (!canUseColumnFilters(base)) {
    throw new Error("column filters need an AND filter");
  }
  const kept = base.opArgs.filter((a) => subExpColumn(a) !== colId);
  return new FilterExp("AND", kept.concat(subs ?? []));
};

// ---------- condition builders ----------

const inExp = (colId: string, op: "IN" | "NOTIN", values: string[]) =>
  new BinRelExp(op, col(colId), constVal(values as any));
const nullExp = (colId: string, isNull: boolean) =>
  new UnaryRelExp(isNull ? "ISNULL" : "NOTNULL", col(colId));

/**
 * Keep (or, with exclude, drop) the rows whose value is one of `values`,
 * plus/minus the empty (NULL) rows.
 *
 * keep:    values + empty  -> (c IN (...) OR c IS NULL)
 *          values          -> c IN (...)
 *          empty           -> c IS NULL
 * exclude: values          -> (c NOT IN (...) OR c IS NULL)  (blanks stay,
 *                             as in Excel; plain NOT IN would drop them)
 *          values + empty  -> c NOT IN (...) AND c IS NOT NULL
 *          empty           -> c IS NOT NULL
 */
export const valueListFilter = (
  colId: string,
  values: string[],
  includeEmpty: boolean,
  exclude: boolean
): SubExp[] => {
  const vals = Array.from(new Set(values));
  const hasVals = vals.length > 0;
  if (!exclude) {
    if (hasVals && includeEmpty) {
      return [
        new FilterExp("OR", [inExp(colId, "IN", vals), nullExp(colId, true)]),
      ];
    }
    if (hasVals) return [inExp(colId, "IN", vals)];
    if (includeEmpty) return [nullExp(colId, true)];
    return [];
  }
  if (hasVals && includeEmpty) {
    return [inExp(colId, "NOTIN", vals), nullExp(colId, false)];
  }
  if (hasVals) {
    return [
      new FilterExp("OR", [inExp(colId, "NOTIN", vals), nullExp(colId, true)]),
    ];
  }
  if (includeEmpty) return [nullExp(colId, false)];
  return [];
};

export type RangeOp = "EQ" | "NEQ" | "GT" | "GE" | "LT" | "LE" | "between";

export const RANGE_OP_LABELS: { [op in RangeOp]: string } = {
  EQ: "=",
  NEQ: "≠",
  GT: ">",
  GE: "≥",
  LT: "<",
  LE: "≤",
  between: "antara",
};

/** Numeric or date comparison; `between` is inclusive (≥ v1 AND ≤ v2). */
export const rangeFilter = (
  colId: string,
  op: RangeOp,
  v1: reltab.Scalar | undefined,
  v2?: reltab.Scalar | undefined
): SubExp[] => {
  const has = (v: any) => v !== undefined && v !== null && v !== "";
  if (op === "between") {
    const ret: SubExp[] = [];
    if (has(v1)) ret.push(new BinRelExp("GE", col(colId), constVal(v1!)));
    if (has(v2)) ret.push(new BinRelExp("LE", col(colId), constVal(v2!)));
    return ret;
  }
  if (!has(v1)) return [];
  return [new BinRelExp(op as BinRelOp, col(colId), constVal(v1!))];
};

export const nullFilter = (colId: string, isNull: boolean): SubExp[] => [
  nullExp(colId, isNull),
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "YYYY-MM-DD" shifted by `days` (calendar arithmetic in UTC). */
export const shiftDate = (d: string, days: number): string => {
  const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
};

/**
 * Dates from..to, both inclusive. "to" becomes `< to + 1 day`, so that a
 * TIMESTAMP on the last day (e.g. 2024-01-31 15:00) is included too.
 */
export const dateRangeFilter = (
  colId: string,
  from: string | null,
  to: string | null
): SubExp[] => {
  const ret: SubExp[] = [];
  if (from && DATE_RE.test(from)) {
    ret.push(new BinRelExp("GE", col(colId), constVal(from)));
  }
  if (to && DATE_RE.test(to)) {
    ret.push(new BinRelExp("LT", col(colId), constVal(shiftDate(to, 1))));
  }
  return ret;
};

// ---------- decoding (to show an existing filter in the popup) ----------

export type ColumnFilterState =
  | { kind: "none" }
  | {
      kind: "values";
      /** "only": keep these values; "except": keep all but these */
      mode: "only" | "except";
      values: string[];
      /** only-mode: empty rows kept; except-mode: empty rows dropped */
      empty: boolean;
    }
  | { kind: "range"; op: RangeOp; v1: reltab.Scalar; v2?: reltab.Scalar }
  | { kind: "dateRange"; from: string | null; to: string | null }
  | { kind: "null"; isNull: boolean }
  | { kind: "other"; description: string };

// plain boolean checks (not type guards: a guard with an `op` argument
// would wrongly narrow the "false" branch)
const isBin = (s: SubExp, op?: string): boolean =>
  s.expType === "BinRelExp" && (op === undefined || s.op === op);
const isUnary = (s: SubExp, op: string): boolean =>
  s.expType === "UnaryRelExp" && s.op === op;
const constOf = (s: SubExp): any =>
  s.expType === "BinRelExp" && s.rhs.expType === "ConstVal"
    ? s.rhs.val
    : undefined;

export const describeSubExps = (subs: SubExp[]): string =>
  subs
    .map((s) => s.toSqlWhere(reltab.getDefaultDialect()))
    .join(" AND ");

export const decodeColumnFilter = (subs: SubExp[]): ColumnFilterState => {
  if (subs.length === 0) return { kind: "none" };
  const other = (): ColumnFilterState => ({
    kind: "other",
    description: describeSubExps(subs),
  });
  if (subs.length === 1) {
    const s = subs[0];
    if (s.expType === "FilterExp") {
      // (c IN (...) OR c IS NULL) / (c NOT IN (...) OR c IS NULL)
      if (s.op === "OR" && s.opArgs.length === 2) {
        const [a, b] = s.opArgs;
        if (isBin(a) && (a.op === "IN" || a.op === "NOTIN") && isUnary(b, "ISNULL")) {
          const values = constOf(a);
          if (Array.isArray(values)) {
            return a.op === "IN"
              ? { kind: "values", mode: "only", values, empty: true }
              : { kind: "values", mode: "except", values, empty: false };
          }
        }
      }
      return other();
    }
    if (isBin(s, "IN") || isBin(s, "NOTIN")) {
      const values = constOf(s);
      if (!Array.isArray(values)) return other();
      // a plain NOT IN (from the sidebar) also drops empty rows
      return s.op === "IN"
        ? { kind: "values", mode: "only", values, empty: false }
        : { kind: "values", mode: "except", values, empty: true };
    }
    if (isUnary(s, "ISNULL")) return { kind: "null", isNull: true };
    if (isUnary(s, "NOTNULL")) return { kind: "null", isNull: false };
    if (isBin(s, "LT") && typeof constOf(s) === "string" && DATE_RE.test(constOf(s))) {
      return { kind: "dateRange", from: null, to: shiftDate(constOf(s), -1) };
    }
    if (isBin(s, "GE") && typeof constOf(s) === "string" && DATE_RE.test(constOf(s))) {
      return { kind: "dateRange", from: constOf(s), to: null };
    }
    if (s.expType === "BinRelExp") {
      const v = constOf(s);
      if (["EQ", "NEQ", "GT", "GE", "LT", "LE"].includes(s.op) && v !== undefined && !Array.isArray(v)) {
        return { kind: "range", op: s.op as RangeOp, v1: v };
      }
    }
    return other();
  }
  if (subs.length === 2) {
    const [a, b] = subs;
    const av = isBin(a) ? constOf(a) : undefined;
    const bv = isBin(b) ? constOf(b) : undefined;
    if (
      isBin(a, "GE") && isBin(b, "LT") &&
      typeof av === "string" && DATE_RE.test(av) &&
      typeof bv === "string" && DATE_RE.test(bv)
    ) {
      return { kind: "dateRange", from: av, to: shiftDate(bv, -1) };
    }
    if (isBin(a, "GE") && isBin(b, "LE")) {
      return { kind: "range", op: "between", v1: constOf(a), v2: constOf(b) };
    }
    if (isBin(a, "NOTIN") && isUnary(b, "NOTNULL")) {
      const values = constOf(a);
      if (Array.isArray(values)) {
        return { kind: "values", mode: "except", values, empty: true };
      }
    }
  }
  return other();
};

// ---------- pasted lists ----------

/**
 * Values pasted from Excel: one per line (CRLF or LF). If everything is on a
 * single line, ";" separates values. Spaces are never separators: account
 * names such as "Biaya Sales" contain spaces.
 */
export const parsePastedValues = (text: string): string[] => {
  let parts = text.split(/\r\n|\n|\r/);
  const nonEmpty = parts.filter((p) => p.trim().length > 0);
  if (nonEmpty.length === 1 && nonEmpty[0].includes(";")) {
    parts = nonEmpty[0].split(";");
  }
  const seen = new Set<string>();
  const ret: string[] = [];
  for (const p of parts) {
    // Excel quotes a copied cell that contains a line break
    let v = p.trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      v = v.slice(1, -1).replace(/""/g, '"');
    }
    if (v.length > 0 && !seen.has(v)) {
      seen.add(v);
      ret.push(v);
    }
  }
  return ret;
};

// ---------- distinct values with counts ----------

export interface ValueCount {
  value: string;
  count: number;
}

const COUNT_COL = "_tadValCount";

/**
 * Distinct non-empty values of `colId` in `source` with their row counts,
 * sorted by value, optionally restricted to values containing `search`
 * (case-insensitive). Built only from reltab query operators.
 */
export const distinctValuesQuery = (
  source: reltab.QueryExp,
  colId: string,
  search: string
): reltab.QueryExp => {
  let fe = reltab.and().isNotNull(col(colId));
  if (search.length > 0) {
    fe = fe.contains(col(colId), constVal(search));
  }
  return source
    .filter(fe)
    .extend(COUNT_COL, constVal(1))
    .groupBy([colId], [["sum", COUNT_COL]])
    .sort([[colId, true]]);
};

export const fetchDistinctValues = async (
  dbc: reltab.DataSourceConnection,
  source: reltab.QueryExp,
  colId: string,
  search: string,
  offset: number,
  limit: number
): Promise<ValueCount[]> => {
  const q = distinctValuesQuery(source, colId, search);
  const res = await dbc.evalQuery(q, offset, limit);
  return res.rowData.map((r: any) => ({
    value: String(r[colId]),
    count: Number(r[COUNT_COL] ?? 0),
  }));
};

export const countEmpty = async (
  dbc: reltab.DataSourceConnection,
  source: reltab.QueryExp,
  colId: string
): Promise<number> =>
  dbc.rowCount(source.filter(reltab.and().isNull(col(colId))));

/** Source query for a column's value list: base query with every other
 * column filter applied (as Excel lists only the values still visible). */
export const valueSourceQuery = (
  baseQuery: reltab.QueryExp,
  fe: FilterExp | null,
  colId: string
): reltab.QueryExp => {
  if (fe == null || fe.opArgs.length === 0) return baseQuery;
  if (!canUseColumnFilters(fe)) return baseQuery.filter(fe);
  const others = fe.opArgs.filter((a) => subExpColumn(a) !== colId);
  return others.length > 0
    ? baseQuery.filter(new FilterExp("AND", others))
    : baseQuery;
};

export type { RelExp };
