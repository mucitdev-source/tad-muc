import * as reltab from "reltab";
import * as csv from "fast-csv";
import * as fs from "fs";
import { once } from "events";
import { BrowserWindow, dialog } from "electron";
import { DataSourceId, DbDataSource } from "reltab";
import { ExportFormat, ParquetExportOptions } from "tadviewer";
import path from "path";
import { XlsxWriter } from "./xlsxWriter";

const PARQUET_COMPRESSIONS = new Set(["uncompressed", "snappy", "gzip", "zstd"]);

export const openExportBeginDialog = async (
  win: BrowserWindow,
  filterRowCount: number,
  query: reltab.QueryExp
) => {
  win.webContents.send("open-export-begin-dialog", {
    openState: true,
    filterRowCount,
  });
};

/*
 * MUC: export through the connection of the data source the window is
 * showing. Upstream always used getExportConnection() (the in-memory database
 * used for CSV/Parquet import), which is null when a .duckdb file was opened
 * first, and the wrong database when one was opened after a CSV.
 */
const exportConnection = async (
  sourceId: DataSourceId
): Promise<DbDataSource> => {
  const conn = (await reltab.getConnection(sourceId)) as DbDataSource;
  if (conn == null || conn.db == null) {
    throw new Error("No data source available for export");
  }
  return conn;
};

const sendSafe = (win: BrowserWindow, channel: string, payload?: any) => {
  if (!win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
};

const exportFailed = (win: BrowserWindow, title: string, err: unknown) => {
  sendSafe(win, "close-export-progress-dialog");
  const msg = err instanceof Error ? err.message : String(err);
  dialog.showErrorBox(title, msg);
};

export const exportFile = async (
  win: BrowserWindow,
  exportFormat: ExportFormat,
  exportPath: string,
  filterRowCount: number,
  query: reltab.QueryExp,
  parquetExportOptions: ParquetExportOptions,
  sourceId: DataSourceId
) => {
  if (exportFormat === "csv") {
    return exportCSV(win, exportPath, filterRowCount, query, sourceId);
  } else if (exportFormat === "parquet") {
    return exportParquet(
      win,
      exportPath,
      query,
      parquetExportOptions,
      sourceId
    );
  } else if (exportFormat === "xlsx") {
    return exportXlsx(win, exportPath, filterRowCount, query, sourceId);
  } else {
    exportFailed(
      win,
      "Export",
      new Error("Unsupported export format: " + exportFormat)
    );
  }
};

const exportParquet = async (
  win: BrowserWindow,
  saveFilename: string,
  query: reltab.QueryExp,
  parquetExportOptions: ParquetExportOptions,
  sourceId: DataSourceId
) => {
  let exportPercent = 0;
  const exportPathBaseName = path.basename(saveFilename);
  sendSafe(win, "open-export-progress-dialog", {
    openState: true,
    exportPathBaseName,
    exportPercent,
  });

  try {
    const appRtc = await exportConnection(sourceId);

    const baseQuery = await appRtc.getSqlForQuery(query);

    // MUC hardening: whitelist the compression codec and escape the path;
    // both were interpolated into SQL unchecked.
    const compression = parquetExportOptions?.compression;
    if (!PARQUET_COMPRESSIONS.has(compression)) {
      throw new Error("Unsupported Parquet compression: " + compression);
    }
    const quotedPath = "'" + saveFilename.replace(/'/g, "''") + "'";
    const copyQuery = `COPY (${baseQuery}) TO ${quotedPath} (FORMAT 'parquet', COMPRESSION '${compression}')`;

    await appRtc.db.runSqlQuery(copyQuery);
  } catch (rawErr) {
    exportFailed(win, "Error saving file", rawErr);
    return;
  }
  sendSafe(win, "export-progress", {
    percentComplete: 1,
  });
};

// maximum number of items outstanding before pause and commit:
// Some studies of sqlite found this number about optimal
const BATCHSIZE = 10000;
const exportCSV = async (
  win: BrowserWindow,
  saveFilename: string,
  filterRowCount: number,
  query: reltab.QueryExp,
  sourceId: DataSourceId
) => {
  let exportPercent = 0;
  const exportPathBaseName = path.basename(saveFilename);

  sendSafe(win, "open-export-progress-dialog", {
    openState: true,
    exportPathBaseName,
    exportPercent,
  });

  let csvStream: ReturnType<typeof csv.format> | null = null;
  let writableStream: fs.WriteStream | null = null;
  try {
    const appRtc = await exportConnection(sourceId);
    const schema = await appRtc.getSchema(query);

    // MUC: explicit header row, written even when there are 0 rows
    csvStream = csv.format({
      headers: schema.columns.map((cid) => schema.displayName(cid)),
      alwaysWriteHeaders: true,
    });
    writableStream = fs.createWriteStream(saveFilename);
    const ws = writableStream;
    const cs = csvStream;
    // MUC: stream errors (e.g. the file is open in Excel) are reported
    // instead of crashing the main process; "finish" means on disk.
    const finished = new Promise<void>((resolve, reject) => {
      ws.on("finish", () => resolve());
      ws.on("error", reject);
      cs.on("error", reject);
    });
    finished.catch(() => {}); // awaited below
    cs.pipe(ws);
    // fail early if the file cannot be opened
    await Promise.race([once(ws, "open"), finished]);

    const mapRow = (row: reltab.Row) => schema.columns.map((cid) => row[cid]);

    let offset = 0;
    while (offset < filterRowCount) {
      const limit = Math.min(BATCHSIZE, filterRowCount - offset);
      const res = await appRtc.evalQuery(query, offset, limit);
      if (res.rowData.length === 0) {
        // fewer rows than expected (data changed): stop, don't loop forever
        break;
      }
      for (const row of res.rowData) {
        cs.write(mapRow(row));
      }
      offset += res.rowData.length;
      sendSafe(win, "export-progress", {
        percentComplete: Math.min(offset / filterRowCount, 0.99),
      });
      if (cs.writableNeedDrain) {
        await Promise.race([once(cs, "drain"), finished]);
      }
    }

    cs.end();
    await finished;
  } catch (rawErr) {
    csvStream?.destroy();
    writableStream?.destroy();
    exportFailed(win, "Error exporting CSV", rawErr);
    return;
  }
  sendSafe(win, "export-progress", {
    percentComplete: 1,
  });
};

/*
 * MUC: Excel export (docs/PRD-produktivitas-konsultan.md F1). Same rows and
 * batches as the CSV export; xlsxWriter.ts writes the workbook to a temporary
 * file that is renamed only when complete.
 */
const exportXlsx = async (
  win: BrowserWindow,
  saveFilename: string,
  filterRowCount: number,
  query: reltab.QueryExp,
  sourceId: DataSourceId
) => {
  sendSafe(win, "open-export-progress-dialog", {
    openState: true,
    exportPathBaseName: path.basename(saveFilename),
    exportPercent: 0,
  });
  let writer: XlsxWriter | null = null;
  try {
    const appRtc = await exportConnection(sourceId);
    const schema = await appRtc.getSchema(query);
    const columns = schema.columns.map((cid) => {
      const ct = schema.columnType(cid);
      return {
        header: schema.displayName(cid),
        kind: ct.kind,
        sqlTypeName: ct.sqlTypeName,
      };
    });
    writer = new XlsxWriter(saveFilename, columns);
    await writer.opened();

    let offset = 0;
    while (offset < filterRowCount) {
      const limit = Math.min(BATCHSIZE, filterRowCount - offset);
      const res = await appRtc.evalQuery(query, offset, limit);
      if (res.rowData.length === 0) break; // data changed: don't loop forever
      await writer.writeRows(
        res.rowData.map((row) => schema.columns.map((cid) => row[cid]))
      );
      offset += res.rowData.length;
      sendSafe(win, "export-progress", {
        percentComplete: Math.min(offset / filterRowCount, 0.99),
      });
    }
    const result = await writer.finish();
    writer = null;
    sendSafe(win, "export-progress", { percentComplete: 1 });
    if (result.truncatedCells > 0 && !win.isDestroyed()) {
      dialog.showMessageBox(win, {
        type: "warning",
        title: "Export",
        message:
          `${result.truncatedCells.toLocaleString("id-ID")} sel dipotong karena ` +
          `melebihi 32.767 karakter (batas Excel).`,
      });
    }
  } catch (rawErr) {
    await writer?.abort();
    exportFailed(win, "Error exporting Excel", rawErr);
  }
};
