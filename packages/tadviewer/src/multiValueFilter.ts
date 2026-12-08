/**
 * Several values in one filter row (MUC, docs/PRD-produktivitas-konsultan.md F4).
 *
 * "=" / "<>" rows hold a list of values shown as chips: one value is EQ/NEQ,
 * two or more are IN/NOT IN. Rows of the same column joined with AND
 * ("akun = 1 AND akun = 2") never match a row; mergeableEqRows finds them so
 * the editor can offer to merge them into one row.
 */
import * as reltab from "reltab";
import { parseNumber, parsePastedValues } from "./columnFilter";

export type ChipValue = string | number;

export const isMultiOp = (op: reltab.RelOp | null): boolean =>
  op === "EQ" || op === "NEQ";

/** Text columns keep the checklist editor for IN; others show chips. */
export const listShownAsChips = (ct: reltab.ColumnType): boolean =>
  !reltab.colIsString(ct);

/** value typed in a chip box -> constant for the column, or null if invalid */
export const parseChipValue = (
  text: string,
  numeric: boolean
): ChipValue | null => {
  if (numeric) return parseNumber(text);
  return text.length > 0 ? text : null;
};

/** pasted text (lines, tabs or ";") -> constants, invalid ones reported */
export const parseChipPaste = (
  text: string,
  numeric: boolean
): { values: ChipValue[]; invalid: string[] } => {
  const values: ChipValue[] = [];
  const invalid: string[] = [];
  for (const s of parsePastedValues(text.replace(/\t/g, "\n"))) {
    const v = parseChipValue(s, numeric);
    if (v === null) invalid.push(s);
    else values.push(v);
  }
  return { values: dedupeValues(values), invalid };
};

export const dedupeValues = (values: ChipValue[]): ChipValue[] => {
  const seen = new Set<string>();
  const ret: ChipValue[] = [];
  for (const v of values) {
    const k = typeof v + ":" + String(v);
    if (!seen.has(k)) {
      seen.add(k);
      ret.push(v);
    }
  }
  return ret;
};

/** one value: EQ / NEQ; several: IN / NOT IN; none: no condition */
export const mkMultiRelExp = (
  columnId: string,
  op: "EQ" | "NEQ",
  values: ChipValue[]
): reltab.BinRelExp | null => {
  const vals = dedupeValues(values);
  if (vals.length === 0) return null;
  if (vals.length === 1) {
    return new reltab.BinRelExp(op, reltab.col(columnId), reltab.constVal(vals[0]));
  }
  return new reltab.BinRelExp(
    op === "EQ" ? "IN" : "NOTIN",
    reltab.col(columnId),
    reltab.constVal(vals as any)
  );
};

/** chips to show for a saved condition, or null if it is not a chip row */
export const chipsOf = (
  relExp: reltab.SubExp | null,
  schema: reltab.Schema
): { op: "EQ" | "NEQ"; values: ChipValue[] } | null => {
  if (relExp == null || relExp.expType !== "BinRelExp") return null;
  if (relExp.rhs.expType !== "ConstVal") return null;
  const cid = relExp.lhsCol();
  if (schema.columnMetadata[cid] == null) return null;
  const val: any = relExp.rhs.val;
  if ((relExp.op === "IN" || relExp.op === "NOTIN") && Array.isArray(val)) {
    if (!listShownAsChips(schema.columnType(cid))) return null;
    return { op: relExp.op === "IN" ? "EQ" : "NEQ", values: val };
  }
  return null;
};

const eqValuesOf = (e: reltab.SubExp | null): { cid: string; values: ChipValue[] } | null => {
  if (e == null || e.expType !== "BinRelExp" || e.rhs.expType !== "ConstVal") {
    return null;
  }
  if (e.lhs.expType !== "ColRef") return null;
  const val: any = e.rhs.val;
  if (e.op === "EQ" && val != null && !Array.isArray(val)) {
    return { cid: e.lhs.colName, values: [val] };
  }
  if (e.op === "IN" && Array.isArray(val)) {
    return { cid: e.lhs.colName, values: val };
  }
  return null;
};

/**
 * Groups of row indexes (2 or more) that compare the same column with "=" or
 * "in" under AND: together they match nothing.
 */
export const mergeableEqRows = (
  boolOp: reltab.BoolOp,
  rows: (reltab.SubExp | null)[]
): { columnId: string; rows: number[] }[] => {
  if (boolOp !== "AND") return [];
  const byCol = new Map<string, number[]>();
  rows.forEach((r, idx) => {
    const ev = eqValuesOf(r);
    if (ev) byCol.set(ev.cid, (byCol.get(ev.cid) ?? []).concat(idx));
  });
  return Array.from(byCol.entries())
    .filter(([, idxs]) => idxs.length > 1)
    .map(([columnId, idxs]) => ({ columnId, rows: idxs }));
};

/**
 * rows with the group merged into its first row; the other rows are deleted
 * (array holes, like FilterEditor's own row delete, so React keys stay put)
 */
export const mergeEqRows = (
  rows: (reltab.SubExp | null)[],
  group: { columnId: string; rows: number[] }
): (reltab.SubExp | null)[] => {
  const values: ChipValue[] = [];
  for (const idx of group.rows) {
    const ev = eqValuesOf(rows[idx]);
    if (ev) values.push(...ev.values);
  }
  const next = rows.slice();
  group.rows.forEach((idx, i) => {
    if (i === 0) next[idx] = mkMultiRelExp(group.columnId, "EQ", values);
    else delete next[idx];
  });
  return next;
};
