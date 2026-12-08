/**
 * MUC (docs/PRD-produktivitas-konsultan.md F5): preview a column type change
 * before it is applied, so values that cannot be read never disappear
 * silently; and suggest NOMINAL for text columns that hold amounts.
 */
import * as React from "react";
import * as reltab from "reltab";
import { Button, Callout, Classes, Dialog, Spinner } from "@blueprintjs/core";
import { StateRef, mutableGet } from "oneref";
import { AppState } from "../AppState";
import { ViewState } from "../ViewState";
import * as actions from "../actions";
import {
  ColumnTypeChoice,
  ConversionPreview,
  NOMINAL_AUTO,
  NOMINAL_EN,
  NOMINAL_ID,
  columnTypeChoice,
  previewConversion,
  sampleColumnValues,
} from "../columnTypes";
import { StyleGuess, detectNumberStyle, looksLikeAmounts } from "../numberFormat";

const fmtCount = (n: number) => n.toLocaleString("id-ID");
const STYLE_LABEL: { [name: string]: string } = {
  [NOMINAL_ID]: "format Indonesia (1.234.567,89)",
  [NOMINAL_EN]: "format Inggris (1,234,567.89)",
};

/** a type pick that should be previewed first */
export const needsConversionPreview = (name: string | null): boolean => {
  if (name === null) return false;
  if (name === NOMINAL_AUTO) return true;
  const c = columnTypeChoice(name);
  return c !== undefined && c.kind !== "string";
};

const resultText = (v: any): string =>
  v === null || v === undefined ? "(kosong)" : String(v);

export interface ColumnConversionDialogProps {
  /** column and the picked type name (NOMINAL_AUTO allowed) */
  request: { cid: string; typeName: string } | null;
  stateRef: StateRef<AppState>;
  onClose: () => void;
}

export const ColumnConversionDialog: React.FC<ColumnConversionDialogProps> = ({
  request,
  stateRef,
  onClose,
}) => {
  // the type to preview; null while the amount format is detected / asked
  const [choiceName, setChoiceName] = React.useState<string | null>(null);
  const [detected, setDetected] = React.useState<StyleGuess | null>(null);
  const [preview, setPreview] = React.useState<ConversionPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const runId = React.useRef(0);

  const vs: ViewState | null = request ? mutableGet(stateRef).viewState : null;
  const displayName =
    request && vs?.rawBaseSchema ? vs.rawBaseSchema.displayName(request.cid) : "";

  const runPreview = async (name: string) => {
    if (!request || !vs?.rawBaseQuery || !vs.rawBaseSchema) return;
    const id = ++runId.current;
    setChoiceName(name);
    setPreview(null);
    setBusy(true);
    try {
      const choice = columnTypeChoice(name) as ColumnTypeChoice;
      const p = await previewConversion(
        vs.dbc,
        vs.rawBaseQuery,
        vs.rawBaseSchema,
        request.cid,
        choice
      );
      if (id === runId.current) setPreview(p);
    } catch (e: any) {
      if (id === runId.current) setError(e?.message ?? String(e));
    } finally {
      if (id === runId.current) setBusy(false);
    }
  };

  React.useEffect(() => {
    setChoiceName(null);
    setDetected(null);
    setPreview(null);
    setError(null);
    if (!request || !vs?.rawBaseQuery || !vs.rawBaseSchema) return;
    if (request.typeName !== NOMINAL_AUTO) {
      runPreview(request.typeName);
      return;
    }
    const id = ++runId.current;
    setBusy(true);
    sampleColumnValues(vs.dbc, vs.rawBaseQuery, vs.rawBaseSchema, request.cid)
      .then((vals) => {
        if (id !== runId.current) return;
        const guess = detectNumberStyle(vals);
        setDetected(guess);
        setBusy(false);
        if (guess === "id") runPreview(NOMINAL_ID);
        else if (guess === "en") runPreview(NOMINAL_EN);
      })
      .catch((e) => {
        if (id !== runId.current) return;
        setError(e?.message ?? String(e));
        setBusy(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const close = () => {
    runId.current++;
    onClose();
  };

  const apply = () => {
    if (!request || !choiceName) return;
    const { cid } = request;
    close();
    actions.setColumnType(cid, choiceName, stateRef).catch((err) => {
      console.error("setColumnType failed: ", err);
    });
  };

  const isNominal = choiceName === NOMINAL_ID || choiceName === NOMINAL_EN;
  const askFormat =
    request?.typeName === NOMINAL_AUTO && detected === "ambiguous" && !choiceName;

  let body: JSX.Element;
  if (error) {
    body = <Callout intent="danger">{`Pratinjau gagal: ${error}`}</Callout>;
  } else if (request?.typeName === NOMINAL_AUTO && detected === "none") {
    body = <p>Kolom ini tidak berisi angka, jadi tidak bisa dijadikan nominal.</p>;
  } else if (askFormat) {
    body = (
      <>
        <p>
          Nilai seperti 1.234 bisa berarti seribu dua ratus tiga puluh empat
          atau satu koma dua tiga empat. Pilih format:
        </p>
        <Button text={STYLE_LABEL[NOMINAL_ID]} onClick={() => runPreview(NOMINAL_ID)} />{" "}
        <Button text={STYLE_LABEL[NOMINAL_EN]} onClick={() => runPreview(NOMINAL_EN)} />
      </>
    );
  } else if (busy || !preview) {
    body = <Spinner size={24} />;
  } else {
    const ok = preview.nonEmpty - preview.failed;
    const other = choiceName === NOMINAL_ID ? NOMINAL_EN : NOMINAL_ID;
    body = (
      <>
        {request?.typeName === NOMINAL_AUTO && isNominal ? (
          <p>
            {`Terdeteksi: ${STYLE_LABEL[choiceName!]}. `}
            <Button
              small
              minimal
              intent="primary"
              text={`Pakai ${STYLE_LABEL[other]}`}
              onClick={() => runPreview(other)}
            />
          </p>
        ) : null}
        <table className="bp4-html-table bp4-html-table-condensed tad-conv-table">
          <thead>
            <tr>
              <th>Asli</th>
              <th>Hasil</th>
            </tr>
          </thead>
          <tbody>
            {preview.samples.map((s, i) => (
              <tr key={i}>
                <td>{s.from}</td>
                <td className={s.to == null ? "tad-conv-failed" : undefined}>
                  {resultText(s.to)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {preview.failed === 0 ? (
          <p>{`Semua ${fmtCount(preview.nonEmpty)} nilai terbaca.`}</p>
        ) : (
          <Callout intent="warning">
            {`${fmtCount(ok)} nilai terbaca. ${fmtCount(preview.failed)} nilai tidak terbaca dan akan menjadi kosong.`}
            {preview.failedSamples.length ? (
              <div className="tad-conv-failed-list">
                {`Contoh: ${preview.failedSamples.join("; ")}`}
              </div>
            ) : null}
          </Callout>
        )}
      </>
    );
  }

  return (
    <Dialog
      title={`Ubah tipe kolom ${displayName}`}
      isOpen={request !== null}
      onClose={close}
    >
      <div className={Classes.DIALOG_BODY}>{body}</div>
      <div className={Classes.DIALOG_FOOTER}>
        <div className={Classes.DIALOG_FOOTER_ACTIONS}>
          <Button onClick={close}>Batal</Button>
          <Button
            intent="primary"
            disabled={!preview || busy || !!error}
            onClick={apply}
          >
            {choiceName ? `Terapkan ${choiceName}` : "Terapkan"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
};

// rows read from the top of the file to suggest NOMINAL (cheap on big files)
const SUGGEST_SAMPLE_ROWS = 1000;

export interface AmountColumnsBannerProps {
  viewState: ViewState;
  stateRef: StateRef<AppState>;
}

/** "Kolom Debit, Kredit terbaca sebagai teks" with a button per column */
export const AmountColumnsBanner: React.FC<AmountColumnsBannerProps> = ({
  viewState,
  stateRef,
}) => {
  const rawQuery = viewState.rawBaseQuery;
  const rawSchema = viewState.rawBaseSchema;
  const [found, setFound] = React.useState<string[]>([]);
  const [dismissed, setDismissed] = React.useState(false);
  const [request, setRequest] = React.useState<{ cid: string; typeName: string } | null>(null);

  React.useEffect(() => {
    setFound([]);
    setDismissed(false);
    if (!rawQuery || !rawSchema) return;
    const textCols = rawSchema.columns.filter(
      (c) => c !== "Rec" && reltab.colIsString(rawSchema.columnType(c))
    );
    if (textCols.length === 0) return;
    let live = true;
    viewState.dbc
      .evalQuery(rawQuery.project(textCols), 0, SUGGEST_SAMPLE_ROWS)
      .then((res) => {
        if (!live) return;
        setFound(
          textCols.filter((c) =>
            looksLikeAmounts(
              res.rowData.map((r) => r[c]).filter((v) => v != null).map(String)
            )
          )
        );
      })
      .catch((e) => console.warn("amount column check failed: ", e));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawQuery]);

  const overridden = viewState.viewParams.columnTypes ?? {};
  const pending = found.filter((c) => overridden[c] === undefined);
  const dialog = (
    <ColumnConversionDialog
      request={request}
      stateRef={stateRef}
      onClose={() => setRequest(null)}
    />
  );
  if (dismissed || pending.length === 0 || !rawSchema) return dialog;
  const names = pending.map((c) => rawSchema.displayName(c));
  return (
    <>
      <Callout className="tad-amount-banner" intent="primary" icon={null}>
        <span>{`Kolom ${names.join(", ")} terbaca sebagai teks. Ubah jadi nominal:`}</span>
        {pending.slice(0, 5).map((c) => (
          <Button
            key={c}
            small
            text={rawSchema.displayName(c)}
            onClick={() => setRequest({ cid: c, typeName: NOMINAL_AUTO })}
          />
        ))}
        <Button small minimal text="Abaikan" onClick={() => setDismissed(true)} />
      </Callout>
      {dialog}
    </>
  );
};
