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

/** MUC: "YYYY-MM-DD" that is a real calendar date (not 2024-02-30). */
export const isValidDateStr = (d: unknown): d is string => {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false;
  const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
};

/** "YYYY-MM-DD" shifted by `days` (calendar arithmetic in UTC); null for
 * an invalid date (instead of silently rolling 2024-02-30 into March). */
export const shiftDate = (d: string, days: number): string | null => {
  if (!isValidDateStr(d)) return null;
  const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
};

/**
 * MUC: number typed in a filter box. Accepts Indonesian (1.234,5) and
 * English (1,234.5) thousands/decimal styles:
 *  - both "." and ",": the rightmost one is the decimal separator, the other
 *    must group thousands correctly ("1,2.3" is refused)
 *  - several of the same separator: thousands ("1.000.000", "1,000,000")
 *  - a single "." or ",": decimal ("12.5", "12,5", "1.234" = 1.234)
 * Returns null for anything else.
 */
export const parseNumber = (s: string): number | null => {
  let t = String(s).trim().replace(/[\s ]/g, "");
  if (t === "") return null;
  let sign = 1;
  if (t[0] === "-" || t[0] === "+") {
    sign = t[0] === "-" ? -1 : 1;
    t = t.slice(1);
  }
  if (!/^[\d.,]+$/.test(t) || !/\d/.test(t)) return null;
  const hasDot = t.includes(".");
  const hasComma = t.includes(",");
  let plain: string;
  if (hasDot && hasComma) {
    const dec = t.lastIndexOf(".") > t.lastIndexOf(",") ? "." : ",";
    const thou = dec === "." ? "," : ".";
    const parts = t.split(dec);
    if (parts.length !== 2) return null;
    const [intPart, fracPart] = parts;
    const groupRe = new RegExp(`^\\d{1,3}(\\${thou}\\d{3})+$`);
    if (!groupRe.test(intPart) || !/^\d+$/.test(fracPart)) return null;
    plain = intPart.split(thou).join("") + "." + fracPart;
  } else if (hasDot || hasComma) {
    const sep = hasDot ? "." : ",";
    const parts = t.split(sep);
    if (parts.length > 2) {
      const groupRe = new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`);
      if (!groupRe.test(t)) return null;
      plain = parts.join("");
    } else {
      const [a, b] = parts;
      if (!/^\d*$/.test(a) || !/^\d*$/.test(b) || (a === "" && b === "")) {
        return null;
      }
      plain = (a === "" ? "0" : a) + "." + (b === "" ? "0" : b);
    }
  } else {
    plain = t;
  }
  const n = sign * Number(plain);
  return Number.isFinite(n) ? n : null;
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
  if (from && isValidDateStr(from)) {
    ret.push(new BinRelExp("GE", col(colId), constVal(from)));
  }
  const next = to ? shiftDate(to, 1) : null;
  if (next != null) {
    ret.push(new BinRelExp("LT", col(colId), constVal(next)));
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

// MUC: literals as DuckDB (the engine actually used) writes them
export const describeSubExps = (subs: SubExp[]): string =>
  subs.map((s) => s.toSqlWhere(reltab.DuckDBDialect)).join(" AND ");

/** What the header popup can edit for a column type. */
export type ColKind = "text" | "number" | "date" | "other";

const isNumberConst = (v: any): boolean =>
  (typeof v === "number" && Number.isFinite(v)) || typeof v === "bigint";

/** the pair [x, y] of `pair` matching (p, q) in either order, or null */
const matchPair = (
  pair: SubExp[],
  p: (s: SubExp) => boolean,
  q: (s: SubExp) => boolean
): [SubExp, SubExp] | null => {
  const [a, b] = pair;
  if (p(a) && q(b)) return [a, b];
  if (p(b) && q(a)) return [b, a];
  return null;
};

/**
 * The popup state for a column's existing conditions.
 * MUC: `colKind` (the popup kind of the column) makes sure a condition the
 * popup cannot show for this column -- e.g. a sidebar `nama = 'Biaya'` on a
 * text column, `tanggal <= '2024-01-31'` on a date column -- decodes as
 * "other" (the popup then warns that OK replaces it) instead of being shown
 * as "all values" and silently dropped. Without colKind the decoding is the
 * same as before. Operand order inside pairs does not matter.
 */
export const decodeColumnFilter = (
  subs: SubExp[],
  colKind?: ColKind
): ColumnFilterState => {
  if (subs.length === 0) return { kind: "none" };
  const other = (): ColumnFilterState => ({
    kind: "other",
    description: describeSubExps(subs),
  });
  const valuesOk = colKind === undefined || colKind === "text";
  const datesOk = colKind === undefined || colKind === "date";
  const numbersOk = colKind === undefined || colKind === "number";
  const isList = (s: SubExp) =>
    (isBin(s, "IN") || isBin(s, "NOTIN")) && Array.isArray(constOf(s));
  const isDateBin = (op: string) => (s: SubExp) =>
    isBin(s, op) && isValidDateStr(constOf(s));
  const rangeConstOk = (v: any) =>
    v !== undefined &&
    v !== null &&
    !Array.isArray(v) &&
    (colKind === undefined || isNumberConst(v));

  if (subs.length === 1) {
    const s = subs[0];
    if (s.expType === "FilterExp") {
      // (c IN (...) OR c IS NULL) / (c NOT IN (...) OR c IS NULL)
      if (valuesOk && s.op === "OR" && s.opArgs.length === 2) {
        const m = matchPair(s.opArgs, isList, (x) => isUnary(x, "ISNULL"));
        if (m) {
          const [a] = m;
          const values = constOf(a);
          return isBin(a, "IN")
            ? { kind: "values", mode: "only", values, empty: true }
            : { kind: "values", mode: "except", values, empty: false };
        }
      }
      return other();
    }
    if (isUnary(s, "ISNULL")) return { kind: "null", isNull: true };
    if (isUnary(s, "NOTNULL")) return { kind: "null", isNull: false };
    if (isList(s)) {
      if (!valuesOk) return other();
      const values = constOf(s);
      // a plain NOT IN (from the sidebar) also drops empty rows
      return isBin(s, "IN")
        ? { kind: "values", mode: "only", values, empty: false }
        : { kind: "values", mode: "except", values, empty: true };
    }
    if (datesOk && isDateBin("LT")(s)) {
      return { kind: "dateRange", from: null, to: shiftDate(constOf(s), -1) };
    }
    if (datesOk && isDateBin("GE")(s)) {
      return { kind: "dateRange", from: constOf(s), to: null };
    }
    if (numbersOk && s.expType === "BinRelExp") {
      const v = constOf(s);
      if (
        ["EQ", "NEQ", "GT", "GE", "LT", "LE"].includes(s.op) &&
        rangeConstOk(v)
      ) {
        return { kind: "range", op: s.op as RangeOp, v1: v };
      }
    }
    return other();
  }
  if (subs.length === 2) {
    if (datesOk) {
      const m = matchPair(subs, isDateBin("GE"), isDateBin("LT"));
      if (m) {
        return {
          kind: "dateRange",
          from: constOf(m[0]),
          to: shiftDate(constOf(m[1]), -1),
        };
      }
    }
    if (numbersOk) {
      const m = matchPair(
        subs,
        (x) => isBin(x, "GE") && rangeConstOk(constOf(x)),
        (x) => isBin(x, "LE") && rangeConstOk(constOf(x))
      );
      if (m) {
        return {
          kind: "range",
          op: "between",
          v1: constOf(m[0]),
          v2: constOf(m[1]),
        };
      }
    }
    if (valuesOk) {
      const m = matchPair(
        subs,
        (x) => isBin(x, "NOTIN") && Array.isArray(constOf(x)),
        (x) => isUnary(x, "NOTNULL")
      );
      if (m) {
        return {
          kind: "values",
          mode: "except",
          values: constOf(m[0]),
          empty: true,
        };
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
type PastedRecord = { v: string; quoted: boolean };

/*
 * MUC: split Excel clipboard text into records, character by character:
 * a cell that contains a line break is copied as "...", with "" for a quote
 * inside, and must stay ONE value (splitting on line breaks first broke it
 * in two). Line breaks inside a quoted cell become "\n". Returns null for an
 * unterminated quote (then the text is not Excel-quoted at all).
 */
const splitPastedRecords = (text: string): PastedRecord[] | null => {
  const recs: PastedRecord[] = [];
  let cur = "";
  let quoted = false;
  let inQuotes = false;
  let atStart = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      if (ch === "\r" && text[i + 1] === "\n") {
        cur += "\n";
        i += 2;
        continue;
      }
      cur += ch === "\r" ? "\n" : ch;
      i++;
      continue;
    }
    if (atStart && ch === '"') {
      inQuotes = true;
      quoted = true;
      atStart = false;
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      recs.push({ v: cur, quoted });
      cur = "";
      quoted = false;
      atStart = true;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    cur += ch;
    atStart = false;
    i++;
  }
  if (inQuotes) return null;
  recs.push({ v: cur, quoted });
  return recs;
};

export const parsePastedValues = (text: string): string[] => {
  let recs: PastedRecord[] =
    splitPastedRecords(text) ??
    text.split(/\r\n|\n|\r/).map((v) => ({ v, quoted: false }));
  const nonEmpty = recs.filter((r) => r.v.trim().length > 0);
  if (
    nonEmpty.length === 1 &&
    !nonEmpty[0].quoted &&
    nonEmpty[0].v.includes(";")
  ) {
    recs = nonEmpty[0].v.split(";").map((v) => ({ v, quoted: false }));
  }
  const seen = new Set<string>();
  const ret: string[] = [];
  for (const r of recs) {
    const v = r.v.trim();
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

const COUNT_COL_BASE = "_tadValCount";
// MUC: never the same name as the column being listed
const countColFor = (colId: string): string =>
  colId === COUNT_COL_BASE ? COUNT_COL_BASE + "_1" : COUNT_COL_BASE;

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
  const countCol = countColFor(colId);
  return source
    .filter(fe)
    .extend(countCol, constVal(1))
    .groupBy([colId], [["sum", countCol]])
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
    count: Number(r[countColFor(colId)] ?? 0),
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
