/**
 * Import CSV files into DuckDb
 */

import * as log from "loglevel";
import * as path from "path";
import { Connection, Database } from "duckdb-async";
import * as prettyHRTime from "pretty-hrtime";
import { initS3 } from "./s3utils";
let uniqMap: { [cid: string]: number } = {};

/* add a numeric _N suffix to an identifer to make it unique */
const uniquify = (src: string): string => {
  let entry = uniqMap[src];
  if (entry === undefined) {
    uniqMap[src] = 1;
    return src; // no suffix needed
  }
  const ret = src + "_" + entry.toString();
  uniqMap[src] = ++entry;
  return ret;
};

/* map to alphanumeric */
const mapIdent = (src: string): string => {
  const ret = src.replace(/[^a-z0-9_]/gi, "_");
  return ret;
};

const isAlpha = (ch: string): boolean => /^[A-Z]$/i.test(ch);

/*
 * MUC hardening: render a file path as a SQL string literal.
 * Upstream interpolated paths directly ('${filePath}'), so a file name
 * containing a single quote could inject arbitrary DuckDB SQL.
 */
const sqlStringLiteral = (s: string): string => "'" + s.replace(/'/g, "''") + "'";

const MAXLEN = 16;

/*
 * MUC: SQL keywords known to DuckDB (lower case). Table names are not quoted
 * in generated SQL, so a file called order.csv or select.csv must not become
 * a table called "order" / "select". Loaded once from duckdb_keywords().
 */
let keywordSet: Set<string> | null = null;
const getKeywords = async (dbConn: Connection): Promise<Set<string>> => {
  if (keywordSet == null) {
    try {
      const rows = await dbConn.all(
        "SELECT keyword_name FROM duckdb_keywords()"
      );
      keywordSet = new Set(
        rows.map((r: any) => String(r.keyword_name).toLowerCase())
      );
    } catch (err) {
      log.warn("csvimport: could not read duckdb_keywords(): ", err);
      return new Set();
    }
  }
  return keywordSet;
};

/* generate a SQL table name from pathname */
export const genTableName = (
  pathname: string,
  keywords: Set<string> = new Set()
): string => {
  const extName = path.extname(pathname);
  const baseName = path.basename(pathname, extName);
  let baseIdent = mapIdent(baseName);
  if (baseIdent.length >= MAXLEN) {
    baseIdent = baseIdent.slice(0, MAXLEN);
  }
  if (
    baseIdent.length === 0 ||
    !isAlpha(baseIdent[0]) ||
    keywords.has(baseIdent.toLowerCase())
  ) {
    baseIdent = "t_" + baseIdent;
  }
  const tableName = uniquify(baseIdent);
  return tableName;
};

/**
 * Native import using DuckDB's built-in import facilities.
 */
export const nativeCSVImport = async (
  db: Database,
  filePath: string,
  tableName?: string
): Promise<string> => {
  const importStart = process.hrtime();

  const dbConn = await db.connect();
  // MUC: always release the connection
  try {
    await initS3(dbConn);
    if (!tableName) {
      tableName = genTableName(filePath, await getKeywords(dbConn));
    }
    const query = `CREATE OR REPLACE TABLE ${tableName} AS SELECT * FROM read_csv_auto(${sqlStringLiteral(filePath)})`;
    try {
      const resRows = await dbConn.all(query);
      const info = resRows[0];
    } catch (err) {
      console.log("caught exception while importing: ", err);
      console.log("retrying with SAMPLE_SIZE=-1:");
      const noSampleQuery = `CREATE OR REPLACE TABLE ${tableName} AS SELECT * FROM read_csv_auto(${sqlStringLiteral(filePath)}, sample_size=-1)`;
      try {
        const resRows = await dbConn.all(noSampleQuery);
        const info = resRows[0];
        log.debug(
          'nativeCSVImport: info.Count: "' + info.Count + '", type: ',
          typeof info.Count
        );
      } catch (noSampleErr) {
        console.log("caught exception with no sampling: ", noSampleErr);
        throw noSampleErr;
      }
    }
  } finally {
    await dbConn.close().catch(() => {});
  }
  const importTime = process.hrtime(importStart);
  log.info(
    "DuckDB nativeCSVImport: import completed in ",
    prettyHRTime(importTime)
  );

  return tableName!;
};

/**
 * Native import using DuckDB's built-in import facilities.
 */
export const nativeParquetImport = async (
  db: Database,
  filePath: string,
  tableName?: string
): Promise<string> => {
  const importStart = process.hrtime();

  const dbConn = await db.connect();
  try {
    await initS3(dbConn);
    if (!tableName) {
      tableName = genTableName(filePath, await getKeywords(dbConn));
    }
    const query = `CREATE OR REPLACE VIEW ${tableName} AS SELECT * FROM parquet_scan(${sqlStringLiteral(filePath)})`;
    log.debug("*** parquet import: ", query);
    try {
      // Creating a view doesn't return a useful result.
      await dbConn.exec(query);
    } catch (err) {
      console.log("caught exception while importing: ", err);
      throw err;
    }
  } finally {
    await dbConn.close().catch(() => {});
  }
  const [es, ens] = process.hrtime(importStart);
  log.info(
    "DuckDB nativeParquetImport: import completed in %ds %dms",
    es,
    ens / 1e6
  );

  return tableName!;
};
