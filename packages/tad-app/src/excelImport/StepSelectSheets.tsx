import * as React from "react";
import { Button, Callout, Checkbox, InputGroup, Intent, NumericInput, Tag } from "@blueprintjs/core";
import { ImportOptions, MAX_HEADER_ROW, PREVIEW_ROWS, SheetScan } from "../../app/excel/excelTypes";
import { indexToColLetters, normalizeHeaderNames, sheetWidth } from "../../app/excel/excelShared";
import { api, errorText, PageWorkbookScan } from "./api";
import { SheetChoice, sheetKey } from "./ExcelImportApp";

interface Props {
  scans: PageWorkbookScan[];
  choices: Map<string, SheetChoice>;
  options: ImportOptions;
  disabled: boolean;
  onChoices: (c: Map<string, SheetChoice>) => void;
  onOptions: (o: ImportOptions) => void;
  onSheetUpdated: (fileId: string, sheet: SheetScan) => void;
  onError: (msg: string | null) => void;
}

const MAX_PREVIEW_COLS = 60;
const MAX_CELL_CHARS = 200;
const ROWS_ABOVE_HEADER = 3;

const cellText = (v: string | null) =>
  v == null ? "" : v.length > MAX_CELL_CHARS ? v.slice(0, MAX_CELL_CHARS) + "…" : v;

export const StepSelectSheets: React.FC<Props> = (p) => {
  const [filter, setFilter] = React.useState("");
  const [focus, setFocus] = React.useState<{ fileId: string; sheetName: string } | null>(() => {
    for (const wb of p.scans) if (wb.sheets.length > 0) return { fileId: wb.fileId, sheetName: wb.sheets[0].sheetName };
    return null;
  });
  const [loading, setLoading] = React.useState(false);

  const setChoice = (fileId: string, sheetName: string, c: Partial<SheetChoice>) => {
    const k = sheetKey(fileId, sheetName);
    const next = new Map(p.choices);
    next.set(k, { ...(next.get(k) ?? { selected: false, headerRow: 1 }), ...c });
    p.onChoices(next);
  };

  const f = filter.trim().toLowerCase();
  const visible = (wb: PageWorkbookScan, sh: SheetScan) =>
    f === "" || wb.fileName.toLowerCase().includes(f) || sh.sheetName.toLowerCase().includes(f);

  const setAllVisible = (selected: boolean) => {
    const next = new Map(p.choices);
    p.scans.forEach((wb) =>
      wb.sheets.forEach((sh) => {
        if (!visible(wb, sh)) return;
        const k = sheetKey(wb.fileId, sh.sheetName);
        const c = next.get(k);
        if (c) next.set(k, { ...c, selected });
      })
    );
    p.onChoices(next);
  };

  const focusWb = focus ? p.scans.find((w) => w.fileId === focus.fileId) : undefined;
  const focusSheet = focusWb?.sheets.find((s) => s.sheetName === focus!.sheetName);
  const focusChoice = focus ? p.choices.get(sheetKey(focus.fileId, focus.sheetName)) : undefined;
  const headerRow = focusChoice?.headerRow ?? 1;

  const applyToAll = () => {
    const next = new Map(p.choices);
    next.forEach((c, k) => {
      if (c.selected) next.set(k, { ...c, headerRow });
    });
    p.onChoices(next);
  };

  // fetch more rows when the header row moves past what the scan kept
  React.useEffect(() => {
    if (!focus || !focusSheet) return;
    const needed = headerRow + PREVIEW_ROWS;
    if (focusSheet.rows.length >= needed || !focusSheet.truncated) return;
    let stale = false;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const sh = await api.preview(focus.fileId, focus.sheetName, headerRow);
        if (!stale) p.onSheetUpdated(focus.fileId, sh);
      } catch (e) {
        if (!stale) p.onError(errorText(e));
      } finally {
        if (!stale) setLoading(false);
      }
    }, 300);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [focus?.fileId, focus?.sheetName, headerRow, focusSheet?.rows.length]);

  const nSelected = Array.from(p.choices.values()).filter((c) => c.selected).length;
  const nTotal = p.choices.size;
  const errors = p.scans.filter((wb) => wb.error);

  return (
    <div className="xi-split">
      <div className="xi-sheet-list">
        <InputGroup
          leftIcon="search"
          placeholder="Saring file / sheet..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ marginBottom: 6 }}
        />
        <div className="xi-toolbar" style={{ marginBottom: 6 }}>
          <Button small text="Pilih semua" disabled={p.disabled} onClick={() => setAllVisible(true)} />
          <Button small text="Kosongkan" disabled={p.disabled} onClick={() => setAllVisible(false)} />
          <span className="xi-muted xi-small">
            {nSelected} dari {nTotal} sheet dipilih
          </span>
        </div>
        {errors.length > 0 && (
          <Callout className="xi-callout" intent={Intent.DANGER} title={`${errors.length} file gagal dibaca`}>
            <ul className="xi-small">
              {errors.map((wb) => (
                <li key={wb.fileId}>
                  <b>{wb.fileName}</b>: {wb.error}
                </li>
              ))}
            </ul>
          </Callout>
        )}
        <div className="xi-sheet-scroll">
          {p.scans.map((wb) => {
            const sheets = wb.sheets.filter((sh) => visible(wb, sh));
            if (sheets.length === 0) return null;
            return (
              <div className="xi-file-group" key={wb.fileId}>
                <div className="xi-file-title" title={wb.fileName}>
                  {wb.fileName}
                </div>
                {sheets.map((sh) => {
                  const c = p.choices.get(sheetKey(wb.fileId, sh.sheetName));
                  const isFocus = focus?.fileId === wb.fileId && focus.sheetName === sh.sheetName;
                  return (
                    <div
                      key={sh.sheetName}
                      className={"xi-sheet-row" + (isFocus ? " focused" : "")}
                      onClick={() => setFocus({ fileId: wb.fileId, sheetName: sh.sheetName })}
                    >
                      <Checkbox
                        checked={!!c?.selected}
                        disabled={p.disabled}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) =>
                          setChoice(wb.fileId, sh.sheetName, { selected: (e.target as HTMLInputElement).checked })
                        }
                      />
                      <span className="xi-sheet-name" title={sh.sheetName}>
                        {sh.sheetName}
                      </span>
                      {sh.hidden && (
                        <Tag minimal round>
                          tersembunyi
                        </Tag>
                      )}
                      {sh.rows.length === 0 && (
                        <Tag minimal round intent={Intent.WARNING}>
                          kosong
                        </Tag>
                      )}
                      <span className="xi-muted xi-small">
                        hdr {c?.headerRow ?? sh.detectedHeaderRow}
                        {sh.estimatedRows != null ? ` · ±${sh.estimatedRows.toLocaleString("id-ID")} baris` : ""}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="xi-options">
          <Checkbox
            label="Lewati baris kosong"
            checked={p.options.skipEmptyRows}
            disabled={p.disabled}
            onChange={(e) => p.onOptions({ ...p.options, skipEmptyRows: (e.target as HTMLInputElement).checked })}
          />
          <Checkbox
            label="Cocokkan header: rapikan spasi & abaikan huruf besar/kecil"
            checked={p.options.normalizeHeaders}
            disabled={p.disabled}
            onChange={(e) =>
              p.onOptions({ ...p.options, normalizeHeaders: (e.target as HTMLInputElement).checked })
            }
          />
          <Checkbox
            label="Tambah kolom _source_file / _source_sheet / _source_row"
            checked={p.options.addSourceColumns}
            disabled={p.disabled}
            onChange={(e) =>
              p.onOptions({ ...p.options, addSourceColumns: (e.target as HTMLInputElement).checked })
            }
          />
        </div>
      </div>

      <div className="xi-preview">
        {focus && focusSheet && focusChoice ? (
          <>
            <div className="xi-toolbar">
              <b className="xi-sheet-name" style={{ flex: "0 1 auto" }} title={`${focusWb!.fileName} / ${focusSheet.sheetName}`}>
                {focusWb!.fileName} / {focusSheet.sheetName}
              </b>
              <span>Baris header:</span>
              <NumericInput
                className="xi-header-input"
                min={1}
                max={MAX_HEADER_ROW}
                value={headerRow}
                disabled={p.disabled}
                onValueChange={(v) => {
                  if (Number.isInteger(v) && v >= 1 && v <= MAX_HEADER_ROW) {
                    setChoice(focus.fileId, focus.sheetName, { headerRow: v });
                  }
                }}
              />
              {headerRow !== focusSheet.detectedHeaderRow && (
                <Button
                  small
                  minimal
                  text={`Deteksi otomatis (${focusSheet.detectedHeaderRow})`}
                  disabled={p.disabled}
                  onClick={() => setChoice(focus.fileId, focus.sheetName, { headerRow: focusSheet.detectedHeaderRow })}
                />
              )}
              <Button
                small
                text="Terapkan ke semua sheet"
                title="Pakai baris header ini untuk semua sheet yang dipilih"
                disabled={p.disabled}
                onClick={applyToAll}
              />
              {loading && <span className="xi-muted">memuat...</span>}
            </div>
            <Preview sheet={focusSheet} headerRow={headerRow} options={p.options} />
          </>
        ) : (
          <div className="xi-empty">Pilih sheet di sebelah kiri untuk melihat pratinjau.</div>
        )}
      </div>
    </div>
  );
};

const Preview: React.FC<{ sheet: SheetScan; headerRow: number; options: ImportOptions }> = ({
  sheet,
  headerRow,
  options,
}) => {
  const first = Math.max(1, headerRow - ROWS_ABOVE_HEADER);
  const last = headerRow + PREVIEW_ROWS - 1;
  const width = Math.max(sheetWidth(sheet.rows, headerRow), (sheet.rows[headerRow - 1] || []).length);
  const shown = Math.min(width, MAX_PREVIEW_COLS);
  const names = normalizeHeaderNames(sheet.rows[headerRow - 1] || [], width, options.addSourceColumns);
  const rowNums: number[] = [];
  for (let r = first; r <= last && r <= sheet.rows.length; r++) rowNums.push(r);
  if (sheet.rows.length === 0) return <div className="xi-empty">Sheet ini kosong.</div>;
  return (
    <>
      <div className="xi-preview-scroll">
        <table className="xi-grid">
          <thead>
            <tr>
              <th />
              {Array.from({ length: shown }, (_, c) => (
                <th key={c} title={names[c]}>
                  {indexToColLetters(c)}: {names[c]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rowNums.map((r) => {
              const row = sheet.rows[r - 1] || [];
              const cls = r < headerRow ? "xi-above" : r === headerRow ? "xi-headrow" : "";
              return (
                <tr key={r} className={cls}>
                  <td className="xi-rownum">{r}</td>
                  {Array.from({ length: shown }, (_, c) => {
                    const v = row[c] ?? null;
                    return (
                      <td key={c} className={v == null ? "xi-null" : ""} title={v ?? ""}>
                        {cellText(v)}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="xi-muted xi-small" style={{ marginTop: 4 }}>
        Baris kuning = header ({width} kolom
        {width > shown ? `, ${shown} pertama ditampilkan` : ""}). Baris abu-abu di atas header tidak diimpor.
        {sheet.dimensionRef ? ` Rentang data: ${sheet.dimensionRef}.` : ""}
        {headerRow > sheet.rows.length && !sheet.truncated ? " Baris header melewati akhir sheet." : ""}
      </div>
    </>
  );
};
