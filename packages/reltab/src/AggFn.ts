/**
 * Aggregation functions.
 *
 */

// We'll eventually want to turn this into a richer type like ColumnType, but let's
// stick with the simple enum for now:
// We'll add "nullstr" here, but don't expect it to show up in any UI; generated
// during toSql elaboration step.
export type AggFn =
  | "avg"
  | "count"
  | "min"
  | "max"
  | "sum"
  | "uniq"
  | "null"
  | "nullstr"
  | "countDistinct";

export const basicAggFns: AggFn[] = ["min", "max", "uniq", "null"];
// MUC: count(DISTINCT) only for text and numbers. In a pivot the leaf rows
// share the column with the counts (UNION ALL): DuckDB unions BIGINT with
// VARCHAR or a number, but not with DATE/TIME/BOOLEAN.
export const stringAggFns: AggFn[] = basicAggFns.concat(["countDistinct"]);
export const numericAggFns: AggFn[] = [
  "avg",
  "count",
  "min",
  "max",
  "sum",
  "uniq",
  "null",
  "countDistinct",
];

/** label shown in the aggregation menu */
export const aggFnDisplayName = (fn: AggFn): string =>
  fn === "countDistinct" ? "count distinct" : fn;
