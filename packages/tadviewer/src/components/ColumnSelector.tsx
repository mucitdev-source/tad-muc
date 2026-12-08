import * as React from "react";
import * as actions from "../actions";
import { IndeterminateCheckbox } from "./IndeterminateCheckbox";
import { ViewParams } from "../ViewParams";
import * as reltab from "reltab";
import { StateRef } from "oneref";
import { AppState } from "../AppState";
import { COLUMN_TYPE_CHOICES, NOMINAL_AUTO } from "../columnTypes";
import {
  ColumnConversionDialog,
  needsConversionPreview,
} from "./ColumnConversion";

export interface ColumnSelectorProps {
  schema: reltab.Schema;
  /** schema as read from the file; enables the per-column type picker */
  rawSchema?: reltab.Schema | null;
  viewParams: ViewParams;
  onColumnClick?: (cid: string) => void;
  stateRef: StateRef<AppState>;
}

const shortenTypeName = (tn: string): string => {
  return tn === "integer" ? "int" : tn;
};

export const ColumnSelector: React.FC<ColumnSelectorProps> = ({
  schema,
  rawSchema,
  viewParams,
  onColumnClick,
  stateRef,
}) => {
  const columnTypes = viewParams.columnTypes ?? {};
  const [typeError, setTypeError] = React.useState<string | null>(null);
  // MUC: conversions that can lose values are previewed first
  const [convRequest, setConvRequest] = React.useState<{
    cid: string;
    typeName: string;
  } | null>(null);

  const handleTypePick = (cid: string, name: string | null) => {
    if (needsConversionPreview(name)) {
      setConvRequest({ cid, typeName: name! });
      return;
    }
    actions.setColumnType(cid, name, stateRef).catch((err) => {
      console.error("setColumnType failed: ", err);
      setTypeError(
        `Tipe kolom ${schema.displayName(cid)} gagal diubah: ${
          err?.message ?? String(err)
        }`
      );
    });
  };

  // MUC: pick another data type for a column (see columnTypes.ts)
  const renderTypeCell = (cid: string, colTypeName: string) => {
    if (!rawSchema || rawSchema.columnMetadata[cid] == null || cid === "Rec") {
      return <td className="col-colType">{colTypeName}</td>;
    }
    const origName = rawSchema.columnType(cid).sqlTypeName;
    const override = columnTypes[cid];
    const title = override
      ? `Diperlakukan sebagai ${override} (tipe asli dari file: ${origName}). Nilai yang tidak bisa diubah jadi kosong. Pilih ${origName} untuk kembali.`
      : `Tipe dari file: ${origName}. Klik untuk memperlakukan kolom ini sebagai tipe lain.`;
    return (
      <td className="col-colType">
        <select
          className={
            "tad-coltype-select" + (override ? " tad-coltype-overridden" : "")
          }
          value={override ?? ""}
          title={title}
          aria-label={`Tipe data kolom ${schema.displayName(cid)}`}
          onChange={(e) => handleTypePick(cid, e.target.value || null)}
        >
          <option value="">{origName}</option>
          {/* MUC: no choice that is the same type as the file's (INTEGER on
              a BIGINT column, DECIMAL on DOUBLE, DATETIME on TIMESTAMP...) */}
          {COLUMN_TYPE_CHOICES.filter(
            (c) =>
              c.name === override ||
              (c.name !== origName && c.castTo !== origName)
          ).map((c) => (
            <option key={c.name} value={c.name} title={c.description}>
              {c.name}
            </option>
          ))}
          {reltab.colIsString(rawSchema.columnType(cid)) ? (
            <option value={NOMINAL_AUTO} title="angka dengan pemisah ribuan, format dideteksi">
              {NOMINAL_AUTO}
            </option>
          ) : null}
        </select>
      </td>
    );
  };
  const handleRowClick = (cid: string) => {
    if (onColumnClick) {
      onColumnClick(cid);
    }
  };

  const renderColumnRow = (cid: string) => {
    const displayName = schema.displayName(cid);
    const colTypeName = shortenTypeName(schema.columnType(cid).sqlTypeName);
    const isShown = viewParams.displayColumns.includes(cid);
    const isPivot = viewParams.vpivots.includes(cid);
    const isSort =
      viewParams.sortKey.findIndex((entry) => entry[0] === cid) !== -1;
    const tooltipContent = <span>{displayName}</span>;
    return (
      <tr key={cid}>
        <td className="col-colName" onClick={(e) => handleRowClick(cid)}>
          <span className="col-colName-text" title={displayName}>
            {displayName}
          </span>
        </td>
        {renderTypeCell(cid, colTypeName)}
        <td className="col-check">
          <input
            className="colSel-check"
            type="checkbox"
            title="Show this column"
            onChange={() => actions.toggleShown(cid, stateRef)}
            checked={isShown}
          />
        </td>
        <td className="col-check">
          <input
            className="colSel-check"
            type="checkbox"
            title="Pivot by column"
            onChange={() => actions.togglePivot(cid, stateRef)}
            checked={isPivot}
          />
        </td>
        <td className="col-check">
          <input
            className="colSel-check"
            type="checkbox"
            title="Sort by column"
            onChange={() => actions.toggleSort(cid, stateRef)}
            checked={isSort}
          />
        </td>
      </tr>
    );
  };

  // render row with checkboxes to select / deselect all items:
  const renderAllRow = () => {
    const allShown = schema.columns.length === viewParams.displayColumns.length;
    const someShown = viewParams.displayColumns.length > 0;
    return (
      <tr className="all-row">
        <td className="col-colName-all">All Columns</td>
        <td className="col-colType" />
        <td className="col-check">
          <IndeterminateCheckbox
            className="colSel-check"
            type="checkbox"
            title="Show all columns"
            /* ref={"showCheckbox-all"} */
            onChange={() => actions.toggleAllShown(stateRef)}
            checked={allShown}
            indeterminate={!allShown && someShown}
          />
        </td>
        <td className="col-check" />
        <td className="col-check" />
      </tr>
    );
  };

  const columnIds = schema.columns.slice();
  columnIds.sort((cid1, cid2) =>
    schema.displayName(cid1).localeCompare(schema.displayName(cid2))
  );
  const allRow = renderAllRow();
  const columnRows = columnIds.map((cid) => renderColumnRow(cid));
  return (
    <div className="column-selector">
      <ColumnConversionDialog
        request={convRequest}
        stateRef={stateRef}
        onClose={() => setConvRequest(null)}
      />
      {typeError ? (
        <div
          className="bp4-callout bp4-intent-danger tad-coltype-error"
          onClick={() => setTypeError(null)}
          title="Klik untuk menutup"
        >
          {typeError}
        </div>
      ) : null}
      <div className="column-selector-header">
        <table className="table table-condensed bp4-interactive column-selector-table">
          <thead>
            <tr>
              <th className="column-selector-th col-colName">Column</th>
              <th className="column-selector-th col-colType" />
              <th className="column-selector-th col-check">Show</th>
              <th className="column-selector-th col-check">Pivot</th>
              <th className="column-selector-th col-check">Sort</th>
            </tr>
          </thead>
          <tbody>{allRow}</tbody>
        </table>
      </div>
      <div className="column-selector-body">
        <table className="table table-condensed table-hover column-selector-table">
          <tbody>{columnRows}</tbody>
        </table>
      </div>
    </div>
  );
};
