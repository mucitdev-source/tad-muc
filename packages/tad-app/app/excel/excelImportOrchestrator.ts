/**
 * Import Data from Excel: coordinator (main process side, no Electron imports
 * so the regression test can run it under plain Node).
 *
 *  1. a pool of worker threads (at most 3 workbooks at a time) parses the
 *     .xlsx files and streams every selected sheet to a temp CSV,
 *  2. each CSV becomes a staging .parquet (all VARCHAR, ZSTD) as soon as it
 *     is complete, and the CSV is deleted,
 *  3. DuckDB merges the staging files with read_parquet(..., union_by_name)
 *     into one ZSTD .parquet, casting only columns whose every value fits
 *     the type (PRD 4.3, option 5a),
 *  4. the temp folder is removed in `finally`.
 *
 * SQL: file paths and the audit values are only ever inserted as string
 * literals (DuckDBDialect.stringLiteral: ' doubled, NUL refused) and column
 * names only through DuckDBDialect.quoteCol (" doubled). The scratch DuckDB
 * has extension auto-install / auto-load switched off.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { Worker } from "worker_threads";
import { DuckDBDialect } from "reltab";
import { createScratchDatabase } from "reltab-duckdb";
import {
  ColumnAudit,
  ColumnOverride,
  ColumnTypeStats,
  CSV_NULL_TOKEN,
  ImportOptions,
  ImportProgress,
  ImportSummary,
  MAX_HEADER_ROW,
  OutputType,
  PREVIEW_ROWS,
  SCAN_ROWS,
  SchemaResult,
  SheetAudit,
  SheetImportPlan,
  SheetImportResult,
  SheetScan,
  SheetSelection,
  SOURCE_FILE_COL,
  SOURCE_ROW_COL,
  SOURCE_SHEET_COL,
  WorkbookScan,
} from "./excelTypes";
import {
  buildSchema,
  columnKey,
  emptyStats,
  mergeStats,
  normalizeHeaderNames,
  planColumns,
  resolveType,
  sampleStatsFor,
  SheetSchemaInput,
  sheetWidth,
  StatsWithEmpty,
} from "./excelShared";

export class ImportCancelled extends Error {
  constructor() {
    super("Import dibatalkan.");
  }
}

// ---------------------------------------------------------------------------
// worker pool

export type WorkerFactory = () => Worker;

export const defaultPoolSize = (): number =>
  Math.min(3, Math.max(1, os.cpus().length - 1));

/** Worker code is read from the app bundle (inside app.asar) and run with eval. */
export const bundleWorkerFactory =
  (bundlePath: string): WorkerFactory =>
  () => {
    const code = fs.readFileSync(bundlePath, "utf8");
    return new Worker(code, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: 1536 },
    });
  };

interface Job {
  msg: any;
  onEvent?: (ev: any) => void;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  id: number;
}

let nextJobId = 1;

export class WorkerPool {
  private slots: Slot[] = [];
  private queue: Job[] = [];
  private destroyed = false;

  constructor(private factory: WorkerFactory, private size = defaultPoolSize()) {}

  run<T = any>(msg: any, onEvent?: (ev: any) => void): Promise<T> {
    if (this.destroyed) return Promise.reject(new Error("worker pool closed"));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ msg, onEvent, resolve, reject });
      this.pump();
    });
  }

  private makeSlot(): Slot {
    const slot: Slot = { worker: this.factory(), job: null, id: 0 };
    slot.worker.on("message", (m: any) => {
      const job = slot.job;
      if (!job || m.id !== slot.id) return;
      if (m.type === "result") {
        slot.job = null;
        job.resolve(m.result);
        this.pump();
      } else if (m.type === "error") {
        slot.job = null;
        job.reject(m.cancelled ? new ImportCancelled() : new Error(m.message));
        this.pump();
      } else if (job.onEvent) {
        job.onEvent(m);
      }
    });
    const dead = (err: Error) => {
      const job = slot.job;
      slot.job = null;
      this.slots = this.slots.filter((s) => s !== slot);
      if (job) job.reject(err);
      if (!this.destroyed) this.pump();
    };
    slot.worker.on("error", (e: any) =>
      dead(
        new Error(
          e?.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? "Memori worker habis saat membaca workbook (shared strings terlalu besar)."
            : String(e?.message ?? e)
        )
      )
    );
    slot.worker.on("exit", (code) => {
      if (slot.job) dead(new Error(`worker berhenti (kode ${code})`));
      else this.slots = this.slots.filter((s) => s !== slot);
    });
    this.slots.push(slot);
    return slot;
  }

  private pump() {
    while (this.queue.length > 0 && !this.destroyed) {
      let slot = this.slots.find((s) => s.job === null);
      if (!slot) {
        if (this.slots.length >= this.size) return;
        slot = this.makeSlot();
      }
      const job = this.queue.shift()!;
      slot.job = job;
      slot.id = nextJobId++;
      slot.worker.postMessage({ ...job.msg, id: slot.id });
    }
  }

  /** Stop running jobs (cooperatively) and drop queued ones. */
  cancel() {
    const q = this.queue;
    this.queue = [];
    q.forEach((j) => j.reject(new ImportCancelled()));
    this.slots.forEach((s) => {
      if (s.job) s.worker.postMessage({ type: "cancel" });
    });
  }

  get busy(): boolean {
    return this.slots.some((s) => s.job !== null);
  }

  /** Wait (up to graceMs) for running jobs to stop, then end every worker. */
  async destroy(graceMs = 5000): Promise<void> {
    this.cancel();
    const t0 = Date.now();
    while (this.busy && Date.now() - t0 < graceMs) {
      await new Promise((r) => setTimeout(r, 50));
    }
    this.destroyed = true;
    await Promise.all(this.slots.map((s) => s.worker.terminate().catch(() => 0)));
    this.slots = [];
  }
}

// ---------------------------------------------------------------------------
// scan

export interface FileRef {
  fileId: string;
  path: string;
  name: string;
}

export const scanFiles = async (
  pool: WorkerPool,
  files: FileRef[],
  onFileDone?: (done: number, total: number) => void
): Promise<WorkbookScan[]> => {
  let done = 0;
  return Promise.all(
    files.map(async (f) => {
      let res: WorkbookScan;
      try {
        const sheets: SheetScan[] = await pool.run({
          type: "scan",
          path: f.path,
          fileName: f.name,
          maxRows: SCAN_ROWS,
        });
        res = { fileId: f.fileId, fileName: f.name, sheets };
        if (sheets.length === 0) res.error = "Workbook tidak memiliki worksheet.";
      } catch (e) {
        if (e instanceof ImportCancelled) throw e;
        res = { fileId: f.fileId, fileName: f.name, sheets: [], error: (e as Error).message };
      }
      done++;
      if (onFileDone) onFileDone(done, files.length);
      return res;
    })
  );
};

/** Re-read a sheet when the chosen header row is past the scanned rows. */
export const ensureHeaderRows = async (
  pool: WorkerPool,
  file: FileRef,
  scan: WorkbookScan,
  sheetName: string,
  headerRow: number
): Promise<SheetScan> => {
  const idx = scan.sheets.findIndex((s) => s.sheetName === sheetName);
  if (idx < 0) throw new Error(`Sheet "${sheetName}" tidak ditemukan di ${file.name}.`);
  const sh = scan.sheets[idx];
  if (!sh.truncated || sh.rows.length >= headerRow + PREVIEW_ROWS) return sh;
  const [fresh]: SheetScan[] = await pool.run({
    type: "scan",
    path: file.path,
    fileName: file.name,
    maxRows: Math.min(headerRow + SCAN_ROWS, MAX_HEADER_ROW + SCAN_ROWS),
    sheetNames: [sheetName],
  });
  if (fresh) {
    fresh.detectedHeaderRow = sh.detectedHeaderRow;
    scan.sheets[idx] = fresh;
    return fresh;
  }
  return sh;
};

// ---------------------------------------------------------------------------
// schema

/** Name used in _source_file and in the wizard; unique among the files. */
export const fileLabels = (files: FileRef[]): Map<string, string> => {
  const byName = new Map<string, FileRef[]>();
  files.forEach((f) => {
    const k = f.name.toLowerCase();
    byName.set(k, [...(byName.get(k) || []), f]);
  });
  const labels = new Map<string, string>();
  files.forEach((f) => {
    const same = byName.get(f.name.toLowerCase())!;
    if (same.length === 1) {
      labels.set(f.fileId, f.name);
    } else {
      // parent folder + name, e.g. "2023\gl.xlsx"
      const parent = path.basename(path.dirname(f.path));
      let label = parent ? `${parent}${path.sep}${f.name}` : f.name;
      if (Array.from(labels.values()).includes(label)) label = f.path;
      labels.set(f.fileId, label);
    }
  });
  return labels;
};

export interface SheetMeta {
  selection: SheetSelection;
  file: FileRef;
  fileLabel: string;
  label: string;
  width: number;
  names: string[];
  estimatedRows: number | null;
}

export const sheetInputs = (
  selections: SheetSelection[],
  files: Map<string, FileRef>,
  scans: Map<string, WorkbookScan>,
  options: ImportOptions
): { inputs: SheetSchemaInput[]; metas: SheetMeta[] } => {
  const usedFiles = Array.from(new Set(selections.map((s) => s.fileId)))
    .map((id) => files.get(id))
    .filter((f): f is FileRef => f != null);
  const labels = fileLabels(usedFiles);
  const inputs: SheetSchemaInput[] = [];
  const metas: SheetMeta[] = [];
  const seen = new Set<string>();
  for (const sel of selections) {
    const file = files.get(sel.fileId);
    const scan = scans.get(sel.fileId);
    if (!file || !scan) throw new Error("File tidak dikenal (pindai ulang).");
    const sh = scan.sheets.find((s) => s.sheetName === sel.sheetName);
    if (!sh) throw new Error(`Sheet "${sel.sheetName}" tidak ditemukan di ${file.name}.`);
    const dupKey = sel.fileId + "\u0000" + sel.sheetName;
    if (seen.has(dupKey)) continue;
    seen.add(dupKey);
    const headerRow = Math.max(1, Math.min(MAX_HEADER_ROW, Math.floor(sel.headerRow) || 1));
    const width = sheetWidth(sh.rows, headerRow);
    const names = normalizeHeaderNames(sh.rows[headerRow - 1] || [], width, options.addSourceColumns);
    const fileLabel = labels.get(file.fileId) || file.name;
    const label = `${fileLabel} / ${sel.sheetName}`;
    inputs.push({ label, names, sampleStats: sampleStatsFor(sh.rows, sh.kinds, headerRow, width, sh.date1904) });
    metas.push({
      selection: { ...sel, headerRow },
      file,
      fileLabel,
      label,
      width,
      names,
      estimatedRows: sh.estimatedRows,
    });
  }
  return { inputs, metas };
};

export const schemaFor = (
  selections: SheetSelection[],
  files: Map<string, FileRef>,
  scans: Map<string, WorkbookScan>,
  options: ImportOptions
): SchemaResult => {
  const { inputs } = sheetInputs(selections, files, scans, options);
  return buildSchema(inputs, options);
};

// ---------------------------------------------------------------------------
// import

export interface ImportJob {
  files: Map<string, FileRef>;
  scans: Map<string, WorkbookScan>;
  selections: SheetSelection[];
  options: ImportOptions;
  overrides: { [key: string]: ColumnOverride };
  outputPath: string;
  /** default: os.tmpdir() */
  tempRoot?: string;
}

export interface ImportRunHooks {
  onProgress: (p: ImportProgress) => void;
  isCancelled: () => boolean;
}

const lit = (s: string) => DuckDBDialect.stringLiteral(s);
const qcol = (s: string) => DuckDBDialect.quoteCol(s);

const removeDir = async (dir: string) => {
  for (let i = 0; i < 20; i++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      // Windows: a handle may be released a moment later
      await new Promise((r) => setTimeout(r, 250));
    }
  }
};

const removeFile = async (p: string) => {
  try {
    await fs.promises.unlink(p);
  } catch (e) {
    // gone already
  }
};

export const runImport = async (
  pool: WorkerPool,
  job: ImportJob,
  hooks: ImportRunHooks
): Promise<ImportSummary> => {
  const t0 = Date.now();
  const { options } = job;
  const { inputs, metas } = sheetInputs(job.selections, job.files, job.scans, options);
  const schema = buildSchema(inputs, options);
  const plan = planColumns(schema, job.overrides, options);
  if (plan.errors.length > 0) throw new Error(plan.errors.join(" "));

  const tempDir = await fs.promises.mkdtemp(
    path.join(job.tempRoot ?? os.tmpdir(), "tad-excel-import-")
  );
  const partial =
    job.outputPath + `.partial-${process.pid}-${Date.now().toString(36)}`;
  let db: any = null;
  let conn: any = null;
  let cancelled = false;
  try {
    const checkCancel = () => {
      if (cancelled || hooks.isCancelled()) {
        cancelled = true;
        throw new ImportCancelled();
      }
    };

    // per sheet plans
    type Item = { meta: SheetMeta; plan: SheetImportPlan; stage: string; result?: SheetImportResult };
    const items: Item[] = metas.map((meta, k) => {
      const columns = meta.names
        .map((name, index) => ({ index, output: plan.outputOfKey.get(columnKey(name, options.normalizeHeaders)) }))
        .filter((c): c is { index: number; output: string } => c.output != null);
      return {
        meta,
        stage: path.join(tempDir, `s${k}.parquet`),
        plan: {
          sheetName: meta.selection.sheetName,
          headerRow: meta.selection.headerRow,
          columns,
          width: meta.width,
          csvPath: path.join(tempDir, `s${k}.csv`),
        },
      };
    });

    db = await createScratchDatabase();
    conn = await db.connect();
    const threads = Math.max(1, Math.min(4, os.cpus().length - 1));
    await conn.exec(
      `SET temp_directory = ${lit(path.join(tempDir, "duckdb-tmp"))}; ` +
        `SET memory_limit = '1GB'; SET preserve_insertion_order = false; SET threads = ${threads};`
    );

    // progress
    const active = new Map<Item, number>();
    let rowsDone = 0;
    let sheetsDone = 0;
    const finished: { label: string; rows: number }[] = [];
    let lastEmit = 0;
    const estimated = metas.every((m) => m.estimatedRows != null)
      ? metas.reduce((a, m) => a + Math.max(0, (m.estimatedRows ?? 0) - m.selection.headerRow), 0)
      : null;
    const emit = (force = false, phase: ImportProgress["phase"] = "sheets", message?: string) => {
      const now = Date.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      let activeRows = 0;
      active.forEach((r) => (activeRows += r));
      hooks.onProgress({
        phase,
        sheetsTotal: items.length,
        sheetsDone,
        rowsDone: rowsDone + activeRows,
        rowsEstimated: estimated,
        finished: finished.slice(),
        active: Array.from(active.entries()).map(([it, rows]) => ({
          label: it.meta.label,
          file: it.meta.fileLabel,
          sheet: it.meta.selection.sheetName,
          rows,
        })),
        elapsedMs: now - t0,
        message,
      });
    };
    emit(true);

    // staging: CSV -> parquet, one at a time, as each sheet finishes
    let stageChain: Promise<void> = Promise.resolve();
    let stageError: Error | null = null;
    const stage = (it: Item) => {
      stageChain = stageChain.then(async () => {
        if (stageError || cancelled) return;
        try {
          const cols = it.plan.columns.map((c) => `${lit(c.output)}: 'VARCHAR'`);
          if (options.addSourceColumns) {
            cols.push(
              `${lit(SOURCE_FILE_COL)}: 'VARCHAR'`,
              `${lit(SOURCE_SHEET_COL)}: 'VARCHAR'`,
              `${lit(SOURCE_ROW_COL)}: 'BIGINT'`
            );
          }
          await conn.exec(
            `COPY (SELECT * FROM read_csv(${lit(it.plan.csvPath)}, header = true, ` +
              `delim = ',', quote = '"', escape = '"', nullstr = ${lit(CSV_NULL_TOKEN)}, ` +
              `allow_quoted_nulls = false, auto_detect = false, strict_mode = true, ` +
              // one CSV line = one Excel row; 16 MB is far above real rows and
              // keeps DuckDB's read buffer small
              `max_line_size = 16777216, buffer_size = 33554432, ` +
              `columns = {${cols.join(", ")}})) ` +
              `TO ${lit(it.stage)} (FORMAT PARQUET, COMPRESSION ZSTD)`
          );
          await removeFile(it.plan.csvPath);
        } catch (e) {
          stageError = new Error(
            `Gagal memproses ${it.meta.label}: ${(e as Error).message}`
          );
          pool.cancel();
        }
      });
    };

    // group sheets per workbook (shared strings are loaded once per workbook)
    const byFile = new Map<string, Item[]>();
    items.forEach((it) => {
      const id = it.meta.file.fileId;
      byFile.set(id, [...(byFile.get(id) || []), it]);
    });
    let firstError: Error | null = null;
    await Promise.all(
      Array.from(byFile.values()).map(async (group) => {
        const file = group[0].meta.file;
        const byName = new Map(group.map((it) => [it.plan.sheetName, it]));
        try {
          await pool.run(
            {
              type: "import",
              path: file.path,
              fileLabel: group[0].meta.fileLabel,
              plans: group.map((it) => it.plan),
              opts: { skipEmptyRows: options.skipEmptyRows, addSourceColumns: options.addSourceColumns },
            },
            (ev) => {
              const it = byName.get(ev.type === "sheetDone" ? ev.result.sheetName : ev.sheetName);
              if (!it) return;
              if (ev.type === "progress") {
                active.set(it, ev.rows);
                emit();
              } else if (ev.type === "sheetDone") {
                active.delete(it);
                it.result = ev.result;
                rowsDone += ev.result.rowCount;
                sheetsDone++;
                finished.push({ label: it.meta.label, rows: ev.result.rowCount });
                emit(true);
                stage(it);
              }
            }
          );
        } catch (e) {
          if (!firstError) firstError = e as Error;
          pool.cancel();
        }
      })
    );
    // a real error wins over the "cancelled" it caused in the other workers
    if (stageError) throw stageError;
    // (assigned inside the callbacks above, so TS cannot narrow it)
    const workerError = firstError as Error | null;
    if (workerError && !(workerError instanceof ImportCancelled)) throw workerError;
    if (workerError || hooks.isCancelled()) {
      cancelled = true;
      throw new ImportCancelled();
    }
    await stageChain;
    if (stageError) throw stageError;
    checkCancel();

    // merged types: statistics of every row of every sheet
    const statsByCol = new Map<string, StatsWithEmpty>();
    plan.outputColumns.forEach((c) => statsByCol.set(c, emptyStats()));
    items.forEach((it) => {
      for (const [out, st] of Object.entries(it.result!.stats)) {
        mergeStats(statsByCol.get(out)!, st as StatsWithEmpty);
      }
    });
    const colTypes = new Map<string, { type: OutputType; reasons: string[] }>();
    plan.outputColumns.forEach((c) => colTypes.set(c, resolveType(statsByCol.get(c)!)));

    emit(true, "merge", "Menggabungkan ke .parquet");
    const select = plan.outputColumns.map((c) => {
      const t = colTypes.get(c)!.type;
      if (t === "VARCHAR") return qcol(c);
      if ((t === "DATE" || t === "TIMESTAMP") && statsByCol.get(c)!.intCount > 0) {
        // plain serials (1900 system, see resolveType) next to ISO dates
        return (
          `CAST(CASE WHEN regexp_full_match(${qcol(c)}, '[0-9]+') ` +
          `THEN DATE '1899-12-30' + CAST(${qcol(c)} AS INTEGER) ` +
          `ELSE CAST(${qcol(c)} AS ${t}) END AS ${t}) AS ${qcol(c)}`
        );
      }
      return `CAST(${qcol(c)} AS ${t}) AS ${qcol(c)}`;
    });
    if (options.addSourceColumns) {
      select.push(qcol(SOURCE_FILE_COL), qcol(SOURCE_SHEET_COL), qcol(SOURCE_ROW_COL));
    }
    const stages = items.map((it) => lit(it.stage)).join(", ");
    await conn.exec(
      `COPY (SELECT ${select.join(", ")} FROM read_parquet([${stages}], union_by_name = true)) ` +
        `TO ${lit(partial)} (FORMAT PARQUET, COMPRESSION ZSTD)`
    );
    checkCancel();
    const expected = items.reduce((a, it) => a + it.result!.rowCount, 0);
    const cnt = await conn.all(`SELECT count(*)::BIGINT AS n FROM read_parquet(${lit(partial)})`);
    const got = Number(cnt[0].n);
    if (got !== expected) {
      throw new Error(`Jumlah baris hasil (${got}) tidak sama dengan input (${expected}).`);
    }
    await conn.close();
    conn = null;
    await db.close();
    db = null;
    try {
      await fs.promises.rename(partial, job.outputPath);
    } catch (e) {
      throw new Error(
        `Tidak bisa menulis "${job.outputPath}" (mungkin sedang dibuka di aplikasi lain): ${
          (e as Error).message
        }`
      );
    }
    const outStat = await fs.promises.stat(job.outputPath);

    const sheetAudits: SheetAudit[] = items.map((it) => ({
      file: it.meta.fileLabel,
      sheet: it.meta.selection.sheetName,
      headerRow: it.meta.selection.headerRow,
      rowCount: it.result!.rowCount,
      skippedEmptyRows: it.result!.skippedEmptyRows,
      cellsOutsideHeader: it.result!.cellsOutsideHeader,
      firstCellOutsideHeader: it.result!.firstCellOutsideHeader,
    }));
    const columnAudits: ColumnAudit[] = plan.outputColumns.map((c) => {
      const missingIn = items
        .filter((it) => !it.plan.columns.some((pc) => pc.output === c))
        .map((it) => it.meta.label);
      const t = colTypes.get(c)!;
      return { name: c, type: t.type, reasons: t.reasons, missingIn };
    });
    emit(true, "done");
    return {
      outputPath: job.outputPath,
      outputName: path.basename(job.outputPath),
      outputSizeBytes: outStat.size,
      fileCount: byFile.size,
      sheetCount: items.length,
      totalRows: expected,
      durationMs: Date.now() - t0,
      sheets: sheetAudits,
      columns: columnAudits,
    };
  } finally {
    try {
      if (conn) await conn.close();
    } catch (e) {
      // ignore
    }
    try {
      if (db) await db.close();
    } catch (e) {
      // ignore
    }
    await removeFile(partial);
    await removeDir(tempDir);
  }
};

export type { ColumnTypeStats };
