import * as React from "react";
import { Button, Callout, Checkbox, HTMLTable, Intent } from "@blueprintjs/core";
import { ExcelFileEntry, SkippedFile } from "../../app/excel/excelTypes";
import { fmtBytes } from "../../app/excel/excelShared";

interface Props {
  files: ExcelFileEntry[];
  skipped: SkippedFile[];
  truncated: boolean;
  includeSubfolders: boolean;
  disabled: boolean;
  onIncludeSubfolders: (v: boolean) => void;
  onAddFiles: () => void;
  onAddFolder: () => void;
  onRemoveFile: (fileId: string) => void;
  onClearFiles: () => void;
}

const MAX_SKIPPED_SHOWN = 200;

export const StepSelectFiles: React.FC<Props> = (p) => {
  const total = p.files.reduce((a, f) => a + f.sizeBytes, 0);
  return (
    <div>
      <div className="xi-toolbar">
        <Button icon="document-open" text="Tambah File..." disabled={p.disabled} onClick={p.onAddFiles} />
        <Button icon="folder-open" text="Tambah Folder..." disabled={p.disabled} onClick={p.onAddFolder} />
        <Checkbox
          label="Sertakan subfolder"
          checked={p.includeSubfolders}
          disabled={p.disabled}
          onChange={(e) => p.onIncludeSubfolders((e.target as HTMLInputElement).checked)}
        />
        <div style={{ flex: 1 }} />
        <span className="xi-muted">
          {p.files.length.toLocaleString("id-ID")} file, {fmtBytes(total)}
        </span>
        <Button
          icon="trash"
          minimal
          text="Hapus Semua"
          disabled={p.disabled || (p.files.length === 0 && p.skipped.length === 0)}
          onClick={p.onClearFiles}
        />
      </div>

      {p.truncated && (
        <Callout className="xi-callout" intent={Intent.WARNING} title="Batas jumlah file tercapai">
          Hanya 2.000 file pertama yang ditambahkan.
        </Callout>
      )}

      {p.skipped.length > 0 && (
        <Callout
          className="xi-callout"
          intent={Intent.WARNING}
          title={`${p.skipped.length.toLocaleString("id-ID")} file dilewati`}
        >
          <ul className="xi-small">
            {p.skipped.slice(0, MAX_SKIPPED_SHOWN).map((s, i) => (
              <li key={i} title={s.folder}>
                <b>{s.name}</b>: {s.reason}
              </li>
            ))}
            {p.skipped.length > MAX_SKIPPED_SHOWN && (
              <li>... dan {p.skipped.length - MAX_SKIPPED_SHOWN} lainnya</li>
            )}
          </ul>
        </Callout>
      )}

      {p.files.length === 0 ? (
        <div className="xi-empty">
          Tambahkan satu atau beberapa file .xlsx, atau satu folder berisi file .xlsx.
          <br />
          File asli hanya dibaca, tidak pernah diubah. File sementara Excel (~$...) dilewati.
        </div>
      ) : (
        <HTMLTable className="xi-table" condensed striped>
          <thead>
            <tr>
              <th style={{ width: 40 }}>#</th>
              <th>Nama file</th>
              <th>Folder</th>
              <th style={{ width: 100, textAlign: "right" }}>Ukuran</th>
              <th style={{ width: 50 }} />
            </tr>
          </thead>
          <tbody>
            {p.files.map((f, i) => (
              <tr key={f.fileId}>
                <td className="xi-muted">{i + 1}</td>
                <td>{f.name}</td>
                <td className="xi-muted xi-path xi-small">{f.folder}</td>
                <td style={{ textAlign: "right" }}>{fmtBytes(f.sizeBytes)}</td>
                <td>
                  <Button
                    icon="cross"
                    minimal
                    small
                    title="Hapus dari daftar"
                    disabled={p.disabled}
                    onClick={() => p.onRemoveFile(f.fileId)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </HTMLTable>
      )}
    </div>
  );
};
