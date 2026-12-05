import * as React from "react";
import { Button, Callout, Checkbox, HTMLTable, InputGroup, Intent, Tag } from "@blueprintjs/core";
import { ColumnOverride, ImportOptions, OutputType, SchemaResult, SOURCE_COLUMNS } from "../../app/excel/excelTypes";
import { ImportColumnPlan, PLAIN_TEXT_REASON } from "../../app/excel/excelShared";
import { OutputChoice } from "./api";

interface Props {
  schema: SchemaResult;
  plan: ImportColumnPlan;
  overrides: { [key: string]: ColumnOverride };
  options: ImportOptions;
  output: OutputChoice | null;
  disabled: boolean;
  onOverrides: (o: { [key: string]: ColumnOverride }) => void;
  onChooseOutput: () => void;
}

const MAX_LIST = 25;

/** VARCHAR for another reason than "only text" (mixed types, leading zeros, ...) */
const isNotable = (reasons: string[]) => reasons.some((r) => r !== PLAIN_TEXT_REASON);

const typeIntent = (t: OutputType, reasons: string[]): Intent =>
  t === "VARCHAR"
    ? isNotable(reasons)
      ? Intent.WARNING
      : Intent.NONE
    : t === "BIGINT" || t === "DOUBLE"
    ? Intent.PRIMARY
    : t === "DATE" || t === "TIMESTAMP"
    ? Intent.SUCCESS
    : Intent.NONE;

const listTitle = (items: string[]) =>
  items.slice(0, MAX_LIST).join("\n") + (items.length > MAX_LIST ? `\n... +${items.length - MAX_LIST}` : "");

export const StepColumnMapping: React.FC<Props> = (p) => {
  const [filter, setFilter] = React.useState("");
  const set = (key: string, o: Partial<ColumnOverride>) =>
    p.onOverrides({ ...p.overrides, [key]: { ...(p.overrides[key] || {}), ...o } });

  // how many schema columns feed each output name
  const groupSize = new Map<string, number>();
  p.plan.outputOfKey.forEach((name) => groupSize.set(name.toLowerCase(), (groupSize.get(name.toLowerCase()) ?? 0) + 1));

  const f = filter.trim().toLowerCase();
  const cols = p.schema.columns.filter(
    (c) =>
      f === "" ||
      c.displayName.toLowerCase().includes(f) ||
      (p.overrides[c.key]?.outputName ?? "").toLowerCase().includes(f) ||
      c.sourceNames.some((n) => n.toLowerCase().includes(f))
  );
  const nIncluded = p.schema.columns.filter((c) => p.overrides[c.key]?.include !== false).length;
  const setAll = (include: boolean) => {
    const next = { ...p.overrides };
    cols.forEach((c) => (next[c.key] = { ...(next[c.key] || {}), include }));
    p.onOverrides(next);
  };

  return (
    <div>
      <div className="xi-toolbar">
        <InputGroup
          leftIcon="search"
          placeholder="Saring kolom..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button small text="Sertakan semua" disabled={p.disabled} onClick={() => setAll(true)} />
        <Button small text="Kecualikan semua" disabled={p.disabled} onClick={() => setAll(false)} />
        <span className="xi-muted">
          {p.schema.columns.length} kolom dari {p.schema.sheetCount} sheet · {nIncluded} disertakan ·{" "}
          {p.plan.outputColumns.length} kolom output
        </span>
      </div>
      <Callout className="xi-callout" intent={Intent.PRIMARY}>
        Beri <b>nama output yang sama</b> pada dua kolom untuk menggabungkannya menjadi satu kolom. Kolom yang
        tidak ada di sebuah sheet diisi NULL untuk baris dari sheet itu. Tipe di bawah adalah <i>prediksi</i>{" "}
        dari contoh baris; tipe akhir ditentukan dari semua baris saat import (jika ada konflik, teks, nilai
        error, atau angka dengan nol di depan, kolom menjadi VARCHAR).
        {p.options.addSourceColumns && <> Kolom pelacak ditambahkan di akhir: {SOURCE_COLUMNS.join(", ")}.</>}
      </Callout>

      {p.plan.errors.length > 0 && (
        <Callout className="xi-callout" intent={Intent.DANGER}>
          {p.plan.errors.map((e, i) => (
            <div key={i}>{e}</div>
          ))}
        </Callout>
      )}

      <HTMLTable className="xi-table" condensed striped>
        <thead>
          <tr>
            <th style={{ width: 36 }} title="Sertakan">✓</th>
            <th>Header di sheet</th>
            <th>Nama kolom output</th>
            <th style={{ width: 120 }}>Ada di</th>
            <th style={{ width: 130 }}>Tipe (prediksi)</th>
          </tr>
        </thead>
        <tbody>
          {cols.map((c) => {
            const ov = p.overrides[c.key] || {};
            const included = ov.include !== false;
            const name = ov.outputName ?? c.displayName;
            const err = p.plan.columnErrors[c.key];
            const merged = included && !err ? groupSize.get(name.trim().toLowerCase()) ?? 0 : 0;
            const partial = c.missingIn.length > 0;
            return (
              <tr key={c.key} className={included ? "" : "xi-excluded"}>
                <td>
                  <Checkbox
                    checked={included}
                    disabled={p.disabled}
                    style={{ margin: 0 }}
                    onChange={(e) => set(c.key, { include: (e.target as HTMLInputElement).checked })}
                  />
                </td>
                <td title={c.sourceNames.join("\n")}>
                  {c.sourceNames[0]}
                  {c.sourceNames.length > 1 && (
                    <span className="xi-muted xi-small"> (+{c.sourceNames.length - 1} ejaan lain)</span>
                  )}
                </td>
                <td>
                  <InputGroup
                    className="xi-name-input"
                    small
                    value={name}
                    disabled={p.disabled || !included}
                    intent={err ? Intent.DANGER : Intent.NONE}
                    onChange={(e) => set(c.key, { outputName: e.target.value })}
                    rightElement={
                      merged > 1 ? (
                        <Tag minimal intent={Intent.PRIMARY}>
                          gabungan {merged}
                        </Tag>
                      ) : undefined
                    }
                  />
                  {err && <div className="xi-colerr">{err}</div>}
                </td>
                <td
                  title={partial ? "Tidak ada di:\n" + listTitle(c.missingIn) : "Ada di semua sheet"}
                >
                  <Tag minimal intent={partial ? Intent.WARNING : Intent.NONE}>
                    {c.presentIn.length} / {p.schema.sheetCount} sheet
                  </Tag>
                </td>
                <td title={c.predictedReasons.join("\n")}>
                  <Tag minimal intent={typeIntent(c.predictedType, c.predictedReasons)}>
                    {c.predictedType}
                  </Tag>
                  {isNotable(c.predictedReasons) && <span className="xi-muted xi-small"> ⓘ</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </HTMLTable>

      <div className="xi-output-box">
        <Button icon="floppy-disk" text="Pilih File Output (.parquet)..." disabled={p.disabled} onClick={p.onChooseOutput} />
        {p.output ? (
          <span className="xi-path">
            <b>{p.output.name}</b> <span className="xi-muted">di {p.output.folder}</span>
          </span>
        ) : (
          <span className="xi-muted">Belum dipilih.</span>
        )}
      </div>
    </div>
  );
};
