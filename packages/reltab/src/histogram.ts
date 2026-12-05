/**
 *
 * Column histograms using reltab
 */

import { ColumnType, colIsNumeric } from "./ColumnType";
import { DataSourceConnection } from "./DataSource";
import { QueryExp } from "./QueryExp";
import { ColumnStatsMap, NumericSummaryStats } from "./ColumnStats";
import { Schema } from "./Schema";
import { TableRep } from "./TableRep";
import { nice, thresholdSturges } from "./d3utils";
import { constVal, cast, minus, col, divide, floor } from "./defs";
import { DuckDBDialect } from "./dialectRegistry";

export interface Bin {
  lower: number;
  upper: number;
}

export function binsForColumn(colStats: NumericSummaryStats): number {
  const nullsCount = colStats.pctNull
    ? Math.ceil(colStats.pctNull * colStats.count)
    : 0;
  const valuesCount = colStats.count - nullsCount;
  if (!(valuesCount > 0)) {
    return 0;
  }
  const numBins = thresholdSturges(valuesCount) + 1;
  return numBins;
}

// TODO: adjust to work with any dialect:
// grab dialect.coreColumnTypes.real
const doubleType = DuckDBDialect.columnTypes["DOUBLE"];
const intType = DuckDBDialect.columnTypes["INTEGER"];

const HIST_COL = "_tad_hist_col";
const HIST_BIN = "_tad_hist_bin";
const HIST_CNT = "_tad_hist_cnt";

// Query and metadata needed to form histogram query for a single column
// We return this way so that we can combine multiple histogram queries
// into a single query.
export interface NumericColumnHistogramQuery {
  colId: string;
  histoQuery: QueryExp; // query to compute histogram
  minVal: number;
  maxVal: number;
  niceMinVal: number;
  niceMaxVal: number;
  binCount: number;
  binWidth: number;
}

export function columnHistogramQuery(
  baseQuery: QueryExp,
  colId: string,
  colType: ColumnType,
  colStats: NumericSummaryStats
): NumericColumnHistogramQuery | null {
  const minVal = colStats.min;
  const maxVal = colStats.max;

  if (minVal == null || maxVal == null || minVal === maxVal) {
    return null;
  }
  const binCount = binsForColumn(colStats);
  // MUC: all values NULL (or a stale count) -> no histogram
  if (!Number.isFinite(binCount) || binCount <= 0) {
    return null;
  }

  const [niceMinVal, niceMaxVal] = nice(minVal, maxVal, binCount);

  const binWidth = (niceMaxVal - niceMinVal) / binCount;

  // add a column with bin number:
  // MUC: internal column names, so a table with its own "column", "bin" or
  // "binCount" column does not collide with them.
  const binQuery = baseQuery
    .extend(HIST_COL, constVal(colId))
    .extend(
      HIST_BIN,
      cast(
        floor(
          divide(
            minus(
              cast(col(colId), doubleType),
              cast(constVal(niceMinVal), doubleType)
            ),
            cast(constVal(binWidth), doubleType)
          )
        ),
        intType
      )
    );

  const histoQuery = binQuery
    .extend(HIST_CNT, constVal(1))
    .project([HIST_COL, HIST_BIN, HIST_CNT])
    .groupBy([HIST_COL, HIST_BIN], [["count", HIST_CNT]]);

  const ret = {
    colId,
    histoQuery,
    minVal,
    maxVal,
    niceMinVal,
    niceMaxVal,
    binCount,
    binWidth,
  };
  return ret;
}

// histogram data for rendering a single column histogram
export interface NumericColumnHistogramData {
  colId: string;
  niceMinVal: number;
  niceMaxVal: number;
  binCount: number;
  binWidth: number;
  binData: number[];
  brushMinVal: number;
  brushMaxVal: number;
}

/*
 *
 * Given the result of running a histogram query, extract the histogram data for a single column
 */
export function getNumericColumnHistogramData(
  colId: string,
  histoQuery: NumericColumnHistogramQuery,
  queryRes: TableRep
): NumericColumnHistogramData {
  const { niceMinVal, niceMaxVal, binCount, binWidth } = histoQuery;
  const numBins = Math.max(Math.ceil((niceMaxVal - niceMinVal) / binWidth), 1);
  const binData = new Array(numBins).fill(0);
  const { rowData } = queryRes;
  // we could do better by partitioning by column id, but unlikely to be a lot of data for now
  for (const row of rowData) {
    if (row[HIST_COL] === colId) {
      // MUC: NULL values have no bin; floating point can put the maximum
      // just past the last bin.
      const rawBin = row[HIST_BIN];
      if (rawBin == null || !Number.isFinite(Number(rawBin))) {
        continue;
      }
      const bin = Math.min(Math.max(Number(rawBin), 0), numBins - 1);
      binData[bin] += Number(row[HIST_CNT]);
    }
  }
  const brushMinVal = niceMinVal;
  const brushMaxVal = niceMaxVal + binWidth;
  return {
    colId,
    niceMinVal,
    niceMaxVal,
    binCount,
    binWidth,
    binData,
    brushMinVal,
    brushMaxVal,
  };
}

export type ColumnHistogramMap = {
  [colId: string]: NumericColumnHistogramData;
};

/**
 * Get the monster query for creating the full column histogram map for all
 * query columns.
 * Exposed primarily for testing; most reltab users should call `getColumnHistogramMap`,
 * which runs the query and provides a useful map of all histogram data.
 * returns: array of NumericColumnHistogramQuery, and combined QueryExp
 */

export function getColumnHistogramMapQuery(
  dsConn: DataSourceConnection,
  baseQuery: QueryExp,
  baseSchema: Schema,
  columnStatsMap: ColumnStatsMap
): [NumericColumnHistogramQuery[], QueryExp | null] {
  const histoMap: ColumnHistogramMap = {};
  const histoCols: string[] = [];

  let histoQuery: QueryExp | null = null;
  let histoInfos: NumericColumnHistogramQuery[] = [];
  for (const colId of baseSchema.columns) {
    const colType = baseSchema.columnType(colId);
    if (colIsNumeric(colType)) {
      const colStats = columnStatsMap[colId];
      if (colStats != null) {
        const histoInfo = columnHistogramQuery(
          baseQuery,
          colId,
          colType,
          colStats as NumericSummaryStats
        );
        if (histoInfo) {
          if (histoQuery == null) {
            histoQuery = histoInfo!.histoQuery;
          } else {
            histoQuery = histoQuery.concat(histoInfo!.histoQuery);
          }
          histoInfos.push(histoInfo);
        }
      }
    }
  }
  return [histoInfos, histoQuery];
}

export async function getColumnHistogramMap(
  dsConn: DataSourceConnection,
  baseQuery: QueryExp,
  baseSchema: Schema,
  columnStatsMap: ColumnStatsMap
): Promise<ColumnHistogramMap> {
  const histoMap: ColumnHistogramMap = {};

  const [histoInfos, histoQuery] = getColumnHistogramMapQuery(
    dsConn,
    baseQuery,
    baseSchema,
    columnStatsMap
  );
  if (histoQuery) {
    const histoRes = await dsConn.evalQuery(histoQuery!);
    for (const histoInfo of histoInfos) {
      const histoData = getNumericColumnHistogramData(
        histoInfo.colId,
        histoInfo,
        histoRes
      );
      histoMap[histoInfo.colId] = histoData;
    }
  }
  return histoMap;
}
