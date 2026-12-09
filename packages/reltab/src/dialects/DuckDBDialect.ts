import { ColumnType, CoreColumnTypes, ColumnTypeMap } from "../ColumnType";
import { BaseSQLDialect } from "../BaseSQLDialect";
import { isNode } from "../util/environ";

const intCT = new ColumnType("INTEGER", "integer");
const realCT = new ColumnType("DOUBLE", "real");
const textCT = new ColumnType("VARCHAR", "string");
const boolCT = new ColumnType("BOOL", "boolean");

interface DuckDBStringRenderer {
  toDuckDBString(): string;
}

function isDuckDBStringRenderer(val: any): val is DuckDBStringRenderer {
  return (
    val != null &&
    typeof val === "object" &&
    !!(val as DuckDBStringRenderer).toDuckDBString
  );
}

const createTimestampStringRenderer = (dateOnly = false) => ({
  stringRender: (val: any) => {
    if (val == null) {
      return "";
    }
    if (isDuckDBStringRenderer(val)) {
      return val.toDuckDBString();
    }
    let retStr: string;
    try {
      retStr = new Date(val).toISOString();
      if (dateOnly) retStr = retStr.split("T")[0];
    } catch (err) {
      if (err instanceof RangeError) {
        console.info(
          "*** DuckDbDialect: Error converting Invalid time value: ",
          val
        );
      } else {
        console.warn(
          "*** DuckDbDialect: Error converting timestamp: ",
          val,
          err
        );
      }
      // Not a lot of great choices here; we'll render as the raw numeric timestamp value
      retStr = String(val);
    }
    return retStr;
  },
});

// see https://duckdb.org/docs/sql/data_types/timestamp
// for timestamp type coverage.
const timestampCT = new ColumnType(
  "TIMESTAMP",
  "timestamp",
  createTimestampStringRenderer()
);

const timestampNSCT = new ColumnType(
  "TIMESTAMP_NS",
  "timestamp",
  createTimestampStringRenderer()
);

const timestampSCT = new ColumnType(
  "TIMESTAMP_S",
  "timestamp",
  createTimestampStringRenderer()
);

const timestampMSCT = new ColumnType(
  "TIMESTAMP_MS",
  "timestamp",
  createTimestampStringRenderer()
);

const datetimeCT = new ColumnType(
  "DATETIME",
  "timestamp",
  createTimestampStringRenderer()
);

const timesWithTimeZoneCT = new ColumnType(
  "TIME WITH TIME ZONE",
  "timestamp",
  createTimestampStringRenderer()
);

const timestampWithTimeZoneCT = new ColumnType(
  "TIMESTAMP WITH TIME ZONE",
  "timestamp",
  createTimestampStringRenderer()
);

const timestampTZCT = new ColumnType(
  "TIMESTAMPTZ",
  "timestamp",
  createTimestampStringRenderer()
);

// a time of day ("13:45:00"); upstream mapped TIME to TIMESTAMP, which showed
// the wrong type name and offered a date range filter for it
const timeCT = new ColumnType("TIME", "timestamp", {
  stringRender: (val: any) => {
    if (val == null) {
      return "";
    }
    if (isDuckDBStringRenderer(val)) {
      return val.toDuckDBString();
    }
    return String(val);
  },
});

const dateCT = new ColumnType(
  "DATE",
  "timestamp",
  createTimestampStringRenderer(true)
);

const blobCT = new ColumnType("BLOB", "blob", {
  stringRender: (val: any) => {
    if (val == null) {
      return "";
    }
    if (isDuckDBStringRenderer(val)) {
      return val.toDuckDBString();
    }
    if (isNode() && val instanceof Buffer) {
      return val.toString();
    }
    if (val instanceof Uint8Array) {
      const decoder = new TextDecoder();
      return decoder.decode(val);
    }
    return JSON.stringify(val);
  },
});

export class DuckDBDialectClass extends BaseSQLDialect {
  private static instance: DuckDBDialectClass;
  readonly dialectName: string = "duckdb";
  readonly requireSubqueryAlias: boolean = false;
  readonly allowNonConstExtend: boolean = true;
  readonly tryCastSupported: boolean = true;
  readonly coreColumnTypes: CoreColumnTypes = {
    integer: intCT,
    real: realCT,
    string: textCT,
    boolean: boolCT,
  };

  readonly columnTypes: ColumnTypeMap = {
    BIGINT: intCT,
    BOOL: boolCT,
    BOOLEAN: boolCT,
    BLOB: blobCT,
    DATE: dateCT,
    DATETIME: datetimeCT,
    DECIMAL: realCT,
    DOUBLE: realCT,
    FLOAT: realCT,
    HUGEINT: intCT,
    INTEGER: intCT,
    REAL: realCT,
    SMALLINT: intCT,
    TINYINT: intCT,
    TEXT: textCT,
    TIME: timeCT,
    "TIME WITH TIME ZONE": timestampWithTimeZoneCT,
    TIMESTAMP: timestampCT,
    TIMESTAMPTZ: timestampTZCT,
    "TIMESTAMP WITH TIME ZONE": timestampWithTimeZoneCT,
    TIMESTAMP_NS: timestampNSCT,
    TIMESTAMP_S: timestampSCT,
    TIMESTAMP_MS: timestampMSCT,
    UBIGINT: intCT,
    UINTEGER: intCT,
    USMALLINT: intCT,
    UTINYINT: intCT,
    VARCHAR: textCT,
  };

  /**
   * DuckDB string literals follow the SQL standard: the only escape is a
   * doubled single quote, and backslash has no special meaning. (The generic
   * sqlEscapeString also turns `"` into `""` and line breaks into `\n`, which
   * DuckDB keeps literally, so such values could never match a filter.)
   * A NUL character cannot be part of a DuckDB query text and is refused.
   */
  stringLiteral(s: string): string {
    if (s.indexOf("\0") >= 0) {
      throw new Error("string constant contains a NUL character");
    }
    return "'" + s.replace(/'/g, "''") + "'";
  }

  /**
   * MUC: a text amount as a number. style "id": 1.234.567,89 (dot thousands,
   * comma decimal); "en": 1,234,567.89. Also reads "Rp"/"IDR", spaces,
   * -1.000, accounting (1.000) and SAP's trailing minus 1.000-. Anything else
   * becomes NULL. Fixed template: the only inputs are the column SQL and a
   * whitelisted style. regexp_matches (not ~, which is a full match with a
   * surprising precedence next to OR).
   */
  parseNumberSql(subExpStr: string, style: "id" | "en"): string {
    const [thou, dec] = style === "id" ? [".", ","] : [",", "."];
    const s = `regexp_replace(trim(CAST(${subExpStr} AS VARCHAR)), '^(Rp|IDR)\\s*', '', 'i')`;
    return (
      `(CASE WHEN regexp_matches(${s}, '^\\(.*\\)$|-$') THEN -1 ELSE 1 END * ` +
      `TRY_CAST(replace(replace(regexp_replace(${s}, '[()\\s]|-$', '', 'g'), ` +
      `'${thou}', ''), '${dec}', '.') AS DOUBLE))`
    );
  }

  /**
   * MUC: an Excel serial day number stored as text or number (45657 =
   * 2024-12-31, 1900 date system, 45657.5 = noon) as DATE / TIMESTAMP;
   * anything else NULL. Only serials 18264..73415 (1950-01-01..2100-12-31,
   * the import's SERIAL_DATE_MIN/MAX) are read, so '2024' or 20240131 stay
   * NULL and the conversion preview counts them. Fixed template like parseNumberSql.
   */
  excelSerialSql(subExpStr: string, asType: "DATE" | "TIMESTAMP"): string {
    const s = `trim(CAST(${subExpStr} AS VARCHAR))`;
    const n = `TRY_CAST(${s} AS DOUBLE)`;
    const v =
      asType === "DATE"
        ? `DATE '1899-12-30' + CAST(floor(${n}) AS INTEGER)`
        : `TIMESTAMP '1899-12-30 00:00:00' + to_microseconds(CAST(round(${n} * 86400000000) AS BIGINT))`;
    return `(CASE WHEN regexp_full_match(${s}, '[0-9]{5}(\\.[0-9]+)?') AND ${n} >= 18264 AND ${n} < 73416 THEN ${v} END)`;
  }

  static getInstance(): DuckDBDialectClass {
    if (!DuckDBDialectClass.instance) {
      DuckDBDialectClass.instance = new DuckDBDialectClass();
    }
    return DuckDBDialectClass.instance;
  }
}

export const DuckDBDialect = DuckDBDialectClass.getInstance();
