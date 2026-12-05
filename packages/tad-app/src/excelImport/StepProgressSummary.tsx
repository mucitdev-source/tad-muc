import * as React from "react";
import { Button, Callout, HTMLTable, Intent, ProgressBar, Tag } from "@blueprintjs/core";
import { ImportFinished, ImportProgress, ImportSummary } from "../../app/excel/excelTypes";
import { fmtBytes, PLAIN_TEXT_REASON, summaryText } from "../../app/excel/excelShared";

interface Props {
  progress: ImportProgress | null;
  finished: ImportFinished | null;
  /** labels ("file / sheet") of the sheets being imported */
  sheets: string[];
  onCopy: (text: string) => void;
}

const num = (n: number) => n.toLocaleString("id-ID");

const fmtDuration = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m} menit ${s % 60} detik` : `${(ms / 1000).toFixed(1)} detik`;
};

export const StepProgressSummary: React.FC<Props> = (p) => {
  if (p.finished?.status === "ok") return <Summary summary={p.finished.summary} onCopy={p.onCopy} />;
  return (
    <div>
      {p.finished?.status === "cancelled" && (
        <Callout className="xi-callout" intent={Intent.WARNING} title="Import dibatalkan">
          Tidak ada file output yang dibuat; berkas sementara sudah dihapus.
        </Callout>
      )}
      {p.finished?.status === "error" && (
        <Callout className="xi-callout" intent={Intent.DANGER} title="Import gagal">
          {p.finished.message}
          <div className="xi-muted xi-small" style={{ marginTop: 4 }}>
            Tidak ada file output yang dibuat; berkas sementara sudah dihapus.
          </div>
        </Callout>
      )}
      <Progress progress={p.progress} sheets={p.sheets} running={p.finished == null} />
    </div>
  );
};

const Progress: React.FC<{ progress: ImportProgress | null; sheets: string[]; running: boolean }> = ({
  progress,
  sheets,
  running,
}) => {
  // local clock between progress events
  const [now, setNow] = React.useState(Date.now());
  const [base] = React.useState(Date.now());
  React.useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [running]);

  const pr = progress;
  const phase = pr?.phase ?? "sheets";
  const elapsed = running ? Math.max(pr?.elapsedMs ?? 0, now - base) : pr?.elapsedMs ?? 0;
  const frac =
    phase === "sheets" && pr && pr.sheetsTotal > 0
      ? pr.rowsEstimated && pr.rowsEstimated > 0
        ? Math.min(1, pr.rowsDone / pr.rowsEstimated)
        : pr.sheetsDone / pr.sheetsTotal
      : phase === "done"
      ? 1
      : undefined;

  const done = new Map((pr?.finished ?? []).map((f) => [f.label, f.rows]));
  const active = new Map((pr?.active ?? []).map((a) => [a.label, a.rows]));

  return (
    <>
      <div className="xi-progress-box">
        <div className="xi-toolbar">
          <b>
            {phase === "sheets"
              ? `Tahap 1 dari 2: membaca sheet (${pr?.sheetsDone ?? 0} / ${pr?.sheetsTotal ?? sheets.length})`
              : phase === "merge"
              ? "Tahap 2 dari 2: menggabungkan ke satu file Parquet"
              : "Selesai"}
          </b>
          <div style={{ flex: 1 }} />
          <span className="xi-muted">Waktu: {fmtDuration(elapsed)}</span>
        </div>
        <ProgressBar
          intent={Intent.PRIMARY}
          value={frac}
          animate={running}
          stripes={running}
        />
        <div className="xi-toolbar" style={{ marginTop: 8, marginBottom: 0 }}>
          <span>
            Baris diproses: <b>{num(pr?.rowsDone ?? 0)}</b>
            {pr?.rowsEstimated ? <span className="xi-muted"> dari ±{num(pr.rowsEstimated)}</span> : null}
          </span>
          {pr?.message && <span className="xi-muted">{pr.message}</span>}
        </div>
      </div>
      <HTMLTable className="xi-table" condensed striped>
        <thead>
          <tr>
            <th>Sheet</th>
            <th style={{ width: 160 }}>Status</th>
            <th style={{ width: 140, textAlign: "right" }}>Baris</th>
          </tr>
        </thead>
        <tbody>
          {sheets.map((label) => {
            const d = done.get(label);
            const a = active.get(label);
            const merged = phase === "merge" || phase === "done";
            return (
              <tr key={label}>
                <td>{label}</td>
                <td>
                  {d != null || merged ? (
                    <Tag minimal intent={Intent.SUCCESS}>
                      selesai
                    </Tag>
                  ) : a != null ? (
                    <Tag minimal intent={Intent.PRIMARY}>
                      sedang dibaca
                    </Tag>
                  ) : running ? (
                    <Tag minimal>menunggu</Tag>
                  ) : (
                    <Tag minimal>-</Tag>
                  )}
                </td>
                <td style={{ textAlign: "right" }}>{d != null ? num(d) : a != null ? num(a) : ""}</td>
              </tr>
            );
          })}
        </tbody>
      </HTMLTable>
    </>
  );
};

const Summary: React.FC<{ summary: ImportSummary; onCopy: (t: string) => void }> = ({ summary: s, onCopy }) => {
  const [copied, setCopied] = React.useState(false);
  // mixed / leading-zero / error columns first, plain text columns last
  const notable = (r: string[]) => r.some((x) => x !== PLAIN_TEXT_REASON);
  const varchar = s.columns
    .filter((c) => c.type === "VARCHAR" && c.reasons.length > 0)
    .sort((a, b) => Number(notable(b.reasons)) - Number(notable(a.reasons)));
  const partial = s.columns.filter((c) => c.missingIn.length > 0);
  const outside = s.sheets.filter((r) => r.cellsOutsideHeader > 0);
  const copy = () => {
    onCopy(summaryText(s));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div>
      <Callout className="xi-callout" intent={Intent.SUCCESS} title="Import selesai">
        <span className="xi-path">{s.outputPath}</span>
      </Callout>
      <div className="xi-stats">
        <Stat label="File / sheet" value={`${num(s.fileCount)} / ${num(s.sheetCount)}`} />
        <Stat label="Total baris" value={num(s.totalRows)} />
        <Stat label="Kolom output" value={num(s.columns.length)} />
        <Stat label="Ukuran file" value={fmtBytes(s.outputSizeBytes)} />
        <Stat label="Durasi" value={fmtDuration(s.durationMs)} />
      </div>
      <div className="xi-toolbar">
        <Button icon={copied ? "tick" : "clipboard"} text={copied ? "Tersalin" : "Salin Ringkasan"} onClick={copy} />
      </div>

      {outside.length > 0 && (
        <Callout className="xi-callout" intent={Intent.WARNING} title="Ada sel di luar kolom header (tidak diimpor)">
          <ul className="xi-small">
            {outside.map((r, i) => (
              <li key={i}>
                {r.file} / {r.sheet}: {num(r.cellsOutsideHeader)} sel, mulai {r.firstCellOutsideHeader}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      <div className="xi-section-title">Baris per sheet</div>
      <HTMLTable className="xi-table" condensed striped>
        <thead>
          <tr>
            <th>File</th>
            <th>Sheet</th>
            <th style={{ textAlign: "right" }}>Baris header</th>
            <th style={{ textAlign: "right" }}>Jumlah baris</th>
            <th style={{ textAlign: "right" }}>Baris kosong dilewati</th>
          </tr>
        </thead>
        <tbody>
          {s.sheets.map((r, i) => (
            <tr key={i}>
              <td>{r.file}</td>
              <td>{r.sheet}</td>
              <td style={{ textAlign: "right" }}>{r.headerRow}</td>
              <td style={{ textAlign: "right" }}>{num(r.rowCount)}</td>
              <td style={{ textAlign: "right" }}>{num(r.skippedEmptyRows)}</td>
            </tr>
          ))}
        </tbody>
      </HTMLTable>

      <div className="xi-section-title">Kolom yang menjadi VARCHAR ({varchar.length})</div>
      {varchar.length === 0 ? (
        <div className="xi-muted">Tidak ada.</div>
      ) : (
        <HTMLTable className="xi-table" condensed striped>
          <thead>
            <tr>
              <th>Kolom</th>
              <th>Alasan</th>
            </tr>
          </thead>
          <tbody>
            {varchar.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className={notable(c.reasons) ? "xi-warn" : "xi-muted"}>{c.reasons.join("; ")}</td>
              </tr>
            ))}
          </tbody>
        </HTMLTable>
      )}

      <div className="xi-section-title">Kolom yang tidak ada di semua sheet ({partial.length})</div>
      {partial.length === 0 ? (
        <div className="xi-muted">Tidak ada; semua kolom ada di semua sheet.</div>
      ) : (
        <HTMLTable className="xi-table" condensed striped>
          <thead>
            <tr>
              <th>Kolom</th>
              <th>Tipe</th>
              <th>Tidak ada di (diisi NULL)</th>
            </tr>
          </thead>
          <tbody>
            {partial.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td>{c.type}</td>
                <td className="xi-small">
                  {c.missingIn.slice(0, 10).join("; ")}
                  {c.missingIn.length > 10 ? ` ... +${c.missingIn.length - 10}` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </HTMLTable>
      )}
    </div>
  );
};

const Stat: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="xi-stat">
    <div className="xi-stat-value">{value}</div>
    <div className="xi-stat-label">{label}</div>
  </div>
);
