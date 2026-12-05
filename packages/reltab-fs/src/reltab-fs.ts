import * as fs from "fs";
import * as log from "loglevel";
import * as path from "path";
import * as fsPromises from "fs/promises";

import {
  ColumnStatsMap,
  DataSourceConnection,
  DataSourceId,
  DataSourceNode,
  DataSourcePath,
  DataSourceProvider,
  DbDataSource,
  DbDriver,
  DuckDBDialect,
  getConnection,
  registerProvider,
  Row,
  Schema,
  SQLDialect,
} from "reltab";
import * as reltabDuckDB from "reltab-duckdb";
import { DuckDBDriver } from "reltab-duckdb";

export const dataFileExtensions = ["csv", "tsv", "parquet", "csv.gz", "tsv.gz"];

interface ImportedFileInfo {
  baseName: string;
  tableName: string | null;
  path: string;
}

let _duckDBDriver: DuckDBDriver | null;
async function getDuckDBDriver(): Promise<DuckDBDriver> {
  if (!_duckDBDriver) {
    let connKey: DataSourceId;

    connKey = {
      providerName: "duckdb",
      resourceId: ":memory:",
    };
    const dsConn = await getConnection(connKey, {
      hidden: true,
      forExport: true,
    });
    const dbds = dsConn as DbDataSource;
    const driver = dbds.db as reltabDuckDB.DuckDBDriver;
    _duckDBDriver = driver;
  }
  return _duckDBDriver;
}

/*
 * MUC: true if the file name ends with one of the data file extensions,
 * case-insensitive. Upstream took everything after the FIRST '.', so
 * "laporan.2025.csv" had extension ".2025.csv" and was hidden, and
 * "DATA.CSV" did not match.
 */
export const isDataFileName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return dataFileExtensions.some(
    (ext) => lower.length > ext.length + 1 && lower.endsWith("." + ext)
  );
};

const isParquetPath = (p: string): boolean =>
  path.extname(p).toLowerCase() === ".parquet";

const ipfsPathPrefixes = ["s3://", "https://"];
export const isIPFSPath = (pathname: string): boolean => {
  for (const prefix of ipfsPathPrefixes) {
    if (pathname.startsWith(prefix)) {
      return true;
    }
  }
  return false;
};

interface ImportInfo {
  tableName: string; // table name used to import this table
  importModTime?: Date; // mod time of the file at time of import, as returned from fs.stat() (iff not an IPFS path)
}

// mapping from pathnames to imported table names:
type ImportMap = { [path: string]: ImportInfo };

export class FSDriver implements DbDriver {
  private dbc: DuckDBDriver;
  private rootPath: string;
  private isDir: boolean;
  private isIPFS: boolean;
  private importMap: ImportMap = {};
  private readonly displayName: string;
  readonly sourceId: DataSourceId;
  readonly dialect: SQLDialect = DuckDBDialect;

  constructor(
    dbc: DuckDBDriver,
    rootPath: string,
    isDir: boolean,
    isIPFS: boolean
  ) {
    this.dbc = dbc;
    this.rootPath = rootPath;
    this.isDir = isDir;
    this.isIPFS = isIPFS;
    this.displayName = rootPath;
    this.sourceId = { providerName: "localfs", resourceId: rootPath };
  }

  async runSqlQuery(query: string): Promise<Row[]> {
    return this.dbc.runSqlQuery(query);
  }

  getTableSchema(tableName: string): Promise<Schema> {
    return this.dbc.getTableSchema(tableName);
  }
  getSqlQuerySchema(sqlQuery: string): Promise<Schema> {
    return this.dbc.getSqlQuerySchema(sqlQuery);
  }

  async getSqlQueryColumnStatsMap(sqlQuery: string): Promise<ColumnStatsMap> {
    return this.dbc.getSqlQueryColumnStatsMap(sqlQuery);
  }

  async getRootNode(): Promise<DataSourceNode> {
    const displayName = path.basename(this.rootPath);
    const rootNode: DataSourceNode = {
      id: ".",
      kind: this.isDir ? "Directory" : "File",
      displayName,
      isContainer: this.isDir,
    };
    return rootNode;
  }
  getTargetPath(dsPath: DataSourcePath): string {
    if (this.isIPFS) {
      return this.rootPath;
    }
    // MUC: the result must stay inside rootPath (no ".." traversal or
    // absolute path components).
    const root = path.resolve(this.rootPath);
    const target = path.resolve(root, ...dsPath.path);
    const rel = path.relative(root, target);
    if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
      throw new Error(
        "getTargetPath: path is outside the opened folder: " +
          JSON.stringify(dsPath.path)
      );
    }
    return target;
  }
  async getChildren(dsPath: DataSourcePath): Promise<DataSourceNode[]> {
    const targetPath = this.getTargetPath(dsPath);
    const dirEnts = await fs.promises.readdir(targetPath, {
      withFileTypes: true,
    });
    const dataEnts = dirEnts.filter((ent) => {
      const isDir = ent.isDirectory();
      if (isDir) {
        return true;
      }
      return isDataFileName(ent.name);
    });
    const childNodes = dataEnts.map((ent) => {
      const isDir = ent.isDirectory();
      const node: DataSourceNode = {
        id: ent.name,
        kind: isDir ? "Directory" : "File",
        displayName: ent.name,
        isContainer: isDir,
      };
      return node;
    });
    return childNodes;
  }

  // Get a table name that can be used in queries:
  async getTableName(dsPath: DataSourcePath): Promise<string> {
    const targetPath = this.getTargetPath(dsPath);
    let importInfo = this.importMap[targetPath];
    if (!importInfo) {
      log.debug(
        "getTableName: no entry found for ",
        targetPath,
        ", importing..."
      );
      let tableName: string;
      if (isParquetPath(targetPath)) {
        tableName = await reltabDuckDB.nativeParquetImport(
          this.dbc.db,
          targetPath
        );
      } else {
        tableName = await reltabDuckDB.nativeCSVImport(this.dbc.db, targetPath);
      }
      if (isIPFSPath(targetPath)) {
        importInfo = {
          tableName,
        };
      } else {
        const fileStats = await fsPromises.stat(targetPath);
        importInfo = {
          tableName,
          importModTime: fileStats.mtime,
        };
      }
      this.importMap[targetPath] = importInfo;
    } else {
      log.debug(" getTableName: ", targetPath, " ---> ", importInfo.tableName);
      if (importInfo.importModTime !== undefined) {
        const fileStats = await fsPromises.stat(targetPath);
        if (fileStats.mtime > importInfo.importModTime) {
          log.debug(
            "**** detected updated file, re-importing: ",
            targetPath,
            fileStats.mtime
          );
          const tableName = importInfo.tableName;
          if (isParquetPath(targetPath)) {
            await reltabDuckDB.nativeParquetImport(
              this.dbc.db,
              targetPath,
              tableName
            );
          } else {
            await reltabDuckDB.nativeCSVImport(
              this.dbc.db,
              targetPath,
              tableName
            );
          }
          importInfo.importModTime = fileStats.mtime;
        }
      }
    }
    return importInfo.tableName;
  }

  // display name for this connection
  async getDisplayName(): Promise<string> {
    return this.displayName;
  }
}

async function connectFileSource(
  pathname: string
): Promise<DataSourceConnection> {
  // MUC: network sources (s3://, https://) are switched off in this build
  // (no httpfs, zero outbound connections); refuse them with a clear message.
  if (isIPFSPath(pathname) || /^[a-z][a-z0-9+.-]+:\/\//i.test(pathname)) {
    throw new Error(
      '"' +
        pathname +
        '": network sources (s3://, https://) are disabled in this build of Tad; open a local file instead.'
    );
  }
  // local file:
  // check if pathname exists
  if (!fs.existsSync(pathname)) {
    let msg = '"' + pathname + '": file not found.';
    throw new Error(msg);
  }
  const fstats = await fs.promises.stat(pathname);
  const isDir = fstats.isDirectory();

  const dbc = await getDuckDBDriver();
  const driver = new FSDriver(dbc, pathname, isDir, false);
  const dsConn = new DbDataSource(driver);
  return dsConn;
}

const localfsDataSourceProvider: DataSourceProvider = {
  providerName: "localfs",
  connect: async (resourceId: any): Promise<DataSourceConnection> => {
    return connectFileSource(resourceId);
  },
};

registerProvider(localfsDataSourceProvider);
