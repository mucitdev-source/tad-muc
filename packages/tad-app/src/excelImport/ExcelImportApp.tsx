/**
 * "Import Data from Excel" wizard (docs/PRD-excel-import.md section 3).
 *
 * MUC hardening: all text from workbooks (sheet names, headers, cell values)
 * is rendered as React text nodes only -- never as HTML.
 */
import * as React from "react";
import { Button, Intent } from "@blueprintjs/core";
import {
  ColumnOverride,
  DEFAULT_IMPORT_OPTIONS,
  ExcelFileEntry,
  ImportFinished,
  ImportOptions,
  ImportProgress,
  SchemaResult,
  SheetScan,
  SheetSelection,
  SkippedFile,
} from "../../app/excel/excelTypes";
import { planColumns } from "../../app/excel/excelShared";
import { api, errorText, OutputChoice, PageWorkbookScan } from "./api";
import { StepSelectFiles } from "./StepSelectFiles";
import { StepSelectSheets } from "./StepSelectSheets";
import { StepColumnMapping } from "./StepColumnMapping";
import { StepProgressSummary } from "./StepProgressSummary";

export type Step = 1 | 2 | 3 | 4;

export interface SheetChoice {
  selected: boolean;
  headerRow: number;
}

export const sheetKey = (fileId: string, sheetName: string) => `${fileId}\u0000${sheetName}`;

const STEP_TITLES = [
  "1. Pilih File / Folder",
  "2. Pilih Sheet & Baris Header",
  "3. Cocokkan Kolom",
  "4. Proses & Ringkasan",
];

export const ExcelImportApp: React.FC = () => {
  const [step, setStep] = React.useState<Step>(1);
  const [files, setFiles] = React.useState<ExcelFileEntry[]>([]);
  const [skipped, setSkipped] = React.useState<SkippedFile[]>([]);
  const [truncated, setTruncated] = React.useState(false);
  const [includeSubfolders, setIncludeSubfolders] = React.useState(true);
  const [scans, setScans] = React.useState<PageWorkbookScan[]>([]);
  const [choices, setChoices] = React.useState<Map<string, SheetChoice>>(new Map());
  const [options, setOptions] = React.useState<ImportOptions>({ ...DEFAULT_IMPORT_OPTIONS });
  const [schema, setSchema] = React.useState<SchemaResult | null>(null);
  const [overrides, setOverrides] = React.useState<{ [key: string]: ColumnOverride }>({});
  const [output, setOutput] = React.useState<OutputChoice | null>(null);
  const [progress, setProgress] = React.useState<ImportProgress | null>(null);
  const [finished, setFinished] = React.useState<ImportFinished | null>(null);
  const [running, setRunning] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const offs = [
      api.onScanProgress((p) => setBusy(`Memindai file ${p.done} / ${p.total} ...`)),
      api.onProgress((p) => setProgress(p)),
      api.onFinished((f) => {
        setFinished(f);
        setRunning(false);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  /** Run an IPC call with the busy indicator; errors go to the footer. */
  const withBusy = async <T,>(msg: string, f: () => Promise<T>): Promise<T | undefined> => {
    setBusy(msg);
    setError(null);
    try {
      return await f();
    } catch (e) {
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  // ---- step 1 ----

  const addResult = (r: { files: ExcelFileEntry[]; skipped: SkippedFile[]; truncated?: boolean } | undefined) => {
    if (!r) return;
    setFiles((old) => old.concat(r.files));
    setSkipped((old) => old.concat(r.skipped));
    if (r.truncated) setTruncated(true);
  };

  const onAddFiles = async () => addResult(await withBusy("Memilih file ...", () => api.addFiles()));
  const onAddFolder = async () =>
    addResult(await withBusy("Mencari file .xlsx di folder ...", () => api.addFolder(includeSubfolders)));
  const onRemoveFile = async (fileId: string) => {
    await withBusy("", () => api.removeFile(fileId));
    setFiles((old) => old.filter((f) => f.fileId !== fileId));
    setScans((old) => old.filter((s) => s.fileId !== fileId));
  };
  const onClearFiles = async () => {
    await withBusy("", () => api.clearFiles());
    setFiles([]);
    setSkipped([]);
    setTruncated(false);
    setScans([]);
    setChoices(new Map());
  };

  const goToSheets = async () => {
    const res = await withBusy("Memindai file ...", () => api.scan());
    if (!res) return;
    setScans(res);
    setChoices((old) => {
      const next = new Map<string, SheetChoice>();
      res.forEach((wb) =>
        wb.sheets.forEach((sh) => {
          const k = sheetKey(wb.fileId, sh.sheetName);
          const prev = old.get(k);
          next.set(
            k,
            prev ?? {
              // hidden and empty sheets start unselected
              selected: !sh.hidden && sh.rows.length > 0,
              headerRow: sh.detectedHeaderRow,
            }
          );
        })
      );
      return next;
    });
    setStep(2);
  };

  // ---- step 2 ----

  const selections = (): SheetSelection[] => {
    const out: SheetSelection[] = [];
    scans.forEach((wb) =>
      wb.sheets.forEach((sh) => {
        const c = choices.get(sheetKey(wb.fileId, sh.sheetName));
        if (c && c.selected) out.push({ fileId: wb.fileId, sheetName: sh.sheetName, headerRow: c.headerRow });
      })
    );
    return out;
  };

  const updateSheet = (fileId: string, sheet: SheetScan) =>
    setScans((old) =>
      old.map((wb) =>
        wb.fileId !== fileId
          ? wb
          : { ...wb, sheets: wb.sheets.map((s) => (s.sheetName === sheet.sheetName ? sheet : s)) }
      )
    );

  const goToColumns = async () => {
    const sel = selections();
    const res = await withBusy("Menyusun skema gabungan ...", () => api.buildSchema(sel, options));
    if (!res) return;
    setSchema(res);
    // keep edits for columns that still exist
    setOverrides((old) => {
      const next: { [key: string]: ColumnOverride } = {};
      res.columns.forEach((c) => {
        if (old[c.key]) next[c.key] = old[c.key];
      });
      return next;
    });
    setStep(3);
  };

  // ---- step 3 ----

  const onChooseOutput = async () => {
    const res = await withBusy("Memilih file output ...", () => api.chooseOutput());
    if (res) setOutput(res);
  };

  const plan = React.useMemo(
    () => (schema ? planColumns(schema, overrides, options) : null),
    [schema, overrides, options]
  );

  const onStart = async () => {
    if (!output || !schema) return;
    setProgress(null);
    setFinished(null);
    const ok = await withBusy("Memulai import ...", () =>
      api.start({ selections: selections(), options, overrides, outputToken: output.outputToken })
    );
    if (ok) {
      setRunning(true);
      setStep(4);
    }
  };

  // ---- step 4 ----

  const onCancel = async () => {
    await withBusy("Membatalkan ...", () => api.cancel());
  };

  const onOpenResult = async () => {
    await withBusy("Membuka hasil di Tad ...", () => api.openResult());
  };

  const onNewImport = async () => {
    await onClearFiles();
    setSchema(null);
    setOverrides({});
    setOutput(null);
    setProgress(null);
    setFinished(null);
    setStep(1);
  };

  // ---- layout ----

  let body: React.ReactNode = null;
  let footer: React.ReactNode = null;
  const disabled = busy != null;
  if (step === 1) {
    body = (
      <StepSelectFiles
        files={files}
        skipped={skipped}
        truncated={truncated}
        includeSubfolders={includeSubfolders}
        disabled={disabled}
        onIncludeSubfolders={setIncludeSubfolders}
        onAddFiles={onAddFiles}
        onAddFolder={onAddFolder}
        onRemoveFile={onRemoveFile}
        onClearFiles={onClearFiles}
      />
    );
    footer = (
      <Button
        intent={Intent.PRIMARY}
        rightIcon="arrow-right"
        text="Lanjut: Pilih Sheet"
        disabled={disabled || files.length === 0}
        onClick={goToSheets}
      />
    );
  } else if (step === 2) {
    const nSel = selections().length;
    body = (
      <StepSelectSheets
        scans={scans}
        choices={choices}
        options={options}
        disabled={disabled}
        onChoices={setChoices}
        onOptions={setOptions}
        onSheetUpdated={updateSheet}
        onError={setError}
      />
    );
    footer = (
      <>
        <Button icon="arrow-left" text="Kembali" disabled={disabled} onClick={() => setStep(1)} />
        <Button
          intent={Intent.PRIMARY}
          rightIcon="arrow-right"
          text={`Lanjut: Cocokkan Kolom (${nSel} sheet)`}
          disabled={disabled || nSel === 0}
          onClick={goToColumns}
        />
      </>
    );
  } else if (step === 3 && schema && plan) {
    body = (
      <StepColumnMapping
        schema={schema}
        plan={plan}
        overrides={overrides}
        options={options}
        output={output}
        disabled={disabled}
        onOverrides={setOverrides}
        onChooseOutput={onChooseOutput}
      />
    );
    footer = (
      <>
        <Button icon="arrow-left" text="Kembali" disabled={disabled} onClick={() => setStep(2)} />
        <Button
          intent={Intent.SUCCESS}
          icon="play"
          text="Mulai Import & Gabung"
          disabled={disabled || plan.errors.length > 0 || plan.outputColumns.length === 0 || !output}
          onClick={onStart}
        />
      </>
    );
  } else if (step === 4) {
    body = (
      <StepProgressSummary
        progress={progress}
        finished={finished}
        sheets={schema?.sheets ?? []}
        onCopy={api.copyText}
      />
    );
    footer = running ? (
      <Button intent={Intent.DANGER} icon="stop" text="Batal" disabled={disabled} onClick={onCancel} />
    ) : (
      <>
        {finished?.status !== "ok" && (
          <Button icon="arrow-left" text="Kembali ke Langkah 3" disabled={disabled} onClick={() => setStep(3)} />
        )}
        <Button icon="refresh" text="Import Baru" disabled={disabled} onClick={onNewImport} />
        {finished?.status === "ok" && (
          <Button
            intent={Intent.PRIMARY}
            icon="th"
            text="Buka di TAD Sekarang"
            disabled={disabled}
            onClick={onOpenResult}
          />
        )}
      </>
    );
  }

  return (
    <div className="xi-app">
      <div className="xi-header">
        <h1>Import & Gabungkan File Excel (.xlsx)</h1>
        <div className="xi-steps">
          {STEP_TITLES.map((t, i) => (
            <div
              key={t}
              className={"xi-step" + (i + 1 === step ? " active" : i + 1 < step ? " done" : "")}
            >
              {t}
            </div>
          ))}
        </div>
      </div>
      <div className="xi-body">{body}</div>
      <div className="xi-footer">
        <div className="xi-footer-msg">
          {error ? (
            <span className="xi-error" title={error}>
              {error}
            </span>
          ) : (
            busy
          )}
        </div>
        <div className="xi-spacer" />
        {footer}
      </div>
    </div>
  );
};
