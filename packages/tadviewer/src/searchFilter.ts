/**
 * Search the whole table (MUC, docs/PRD-produktivitas-konsultan.md F2).
 *
 * The search is a filter kept next to the user's filter (ViewParams.searchExp)
 * and combined with it for the view and the export; it is not saved to .tad
 * files. Built from query AST nodes only (CONTAINS escapes % and _).
 */
import * as reltab from "reltab";
import { parseNumber } from "./columnFilter";

export const MIN_SEARCH_LENGTH = 2;

const VARCHAR = new reltab.ColumnType("VARCHAR", "string");

/**
 * Rows where any of `columns` contains `term` (case-insensitive). Numeric
 * columns are compared as text and, when the term reads as a number
 * ("1.500.000", "1,500,000"), also by value.
 */
export const buildSearchFilter = (
  schema: reltab.Schema,
  columns: string[],
  term: string
): reltab.FilterExp | null => {
  const t = term.trim();
  if (t.length < MIN_SEARCH_LENGTH) return null;
  const n = parseNumber(t);
  const subs: reltab.SubExp[] = [];
  for (const c of columns) {
    if (c === "Rec" || schema.columnMetadata[c] == null) continue;
    const ct = schema.columnType(c);
    const lhs = reltab.colIsString(ct)
      ? reltab.col(c)
      : reltab.cast(reltab.col(c), VARCHAR);
    subs.push(new reltab.BinRelExp("CONTAINS", lhs, reltab.constVal(t)));
    if (n !== null && reltab.colIsNumeric(ct)) {
      subs.push(new reltab.BinRelExp("EQ", reltab.col(c), reltab.constVal(n)));
    }
  }
  return subs.length ? new reltab.FilterExp("OR", subs) : null;
};

/** the user's filter AND the search (either may be missing) */
export const combineFilters = (
  filterExp: reltab.FilterExp,
  searchExp: reltab.FilterExp | null | undefined
): reltab.FilterExp => {
  if (searchExp == null) return filterExp;
  if (filterExp.opArgs.length === 0) {
    return new reltab.FilterExp("AND", [searchExp]);
  }
  // an AND (or a single condition) takes the search as one more condition;
  // an OR of several rows is kept whole as a group
  return filterExp.op === "AND" || filterExp.opArgs.length === 1
    ? new reltab.FilterExp("AND", filterExp.opArgs.concat([searchExp]))
    : new reltab.FilterExp("AND", [filterExp, searchExp]);
};
