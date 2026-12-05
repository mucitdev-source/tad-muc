/**
 * Excel AutoFilter style popup for one column, opened from the ▼ icon in
 * the column header. It edits the same viewParams.filterExp as the Filter
 * panel: the column's conditions are replaced, other columns are kept, and
 * all are combined with AND.
 */
import * as React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom";
import * as reltab from "reltab";
import {
  Button,
  Callout,
  Checkbox,
  Classes,
  HTMLSelect,
  InputGroup,
} from "@blueprintjs/core";
import {
  canUseColumnFilters,
  ColKind,
  dateRangeFilter,
  decodeColumnFilter,
  getColumnFilter,
  nullFilter,
  parseNumber,
  RANGE_OP_LABELS,
  rangeFilter,
  RangeOp,
  setColumnFilter,
  valueSourceQuery,
} from "../columnFilter";
import {
  ChecklistSelection,
  selectionFromState,
  selectionToSubExps,
  ValueChecklist,
} from "./ValueChecklist";

export interface ColumnFilterAnchor {
  columnId: string;
  /** viewport coordinates of the clicked icon */
  left: number;
  top: number;
  bottom: number;
}

export interface ColumnFilterPopupProps {
  anchor: ColumnFilterAnchor;
  dbc: reltab.DataSourceConnection;
  baseQuery: reltab.QueryExp;
  schema: reltab.Schema;
  filterExp: reltab.FilterExp;
  onApply: (fe: reltab.FilterExp) => void;
  onClose: () => void;
}

export const colKindOf = (ct: reltab.ColumnType | undefined): ColKind => {
  if (!ct) return "other";
  if (ct.kind === "string") return "text";
  if (reltab.colIsNumeric(ct)) return "number";
  // a time of day has no date range; only Kosong / Tidak kosong
  if (/^TIME( WITH TIME ZONE)?$/.test(ct.sqlTypeName)) return "other";
  if (ct.kind === "date" || ct.kind === "timestamp" || ct.kind === "datetime") {
    return "date";
  }
  return "other";
};

type Mode = "main" | "empty" | "notEmpty";

const POPUP_WIDTH = 300;

export const ColumnFilterPopup: React.FunctionComponent<
  ColumnFilterPopupProps
> = ({ anchor, dbc, baseQuery, schema, filterExp, onApply, onClose }) => {
  const { columnId } = anchor;
  const colType =
    schema.columnMetadata[columnId] != null
      ? schema.columnType(columnId)
      : undefined;
  const kind = colKindOf(colType);
  const usable = canUseColumnFilters(filterExp);
  const current = useMemo(
    () => decodeColumnFilter(getColumnFilter(filterExp, columnId), kind),
    [filterExp, columnId, kind]
  );
  // MUC: a filter the popup cannot show ("other") is only replaced after
  // the user actually picks something here
  const [touched, setTouched] = useState(false);
  const touch =
    <T extends any[]>(fn: (...args: T) => void) =>
    (...args: T) => {
      setTouched(true);
      fn(...args);
    };

  const initialMode: Mode =
    current.kind === "null" && kind !== "text"
      ? current.isNull
        ? "empty"
        : "notEmpty"
      : "main";
  const [mode, setMode] = useState<Mode>(initialMode);

  // text
  const [selection, setSelection] = useState<ChecklistSelection>(() =>
    selectionFromState(current)
  );
  const [exclude, setExclude] = useState(false);
  const sourceQuery = useMemo(
    () => valueSourceQuery(baseQuery, filterExp, columnId),
    [baseQuery, filterExp, columnId]
  );

  // number
  const [numOp, setNumOp] = useState<RangeOp>(
    current.kind === "range" ? current.op : "EQ"
  );
  const [num1, setNum1] = useState<string>(
    current.kind === "range" && current.v1 != null ? String(current.v1) : ""
  );
  const [num2, setNum2] = useState<string>(
    current.kind === "range" && current.v2 != null ? String(current.v2) : ""
  );

  // date
  const [dateFrom, setDateFrom] = useState<string>(
    current.kind === "dateRange" ? current.from ?? "" : ""
  );
  const [dateTo, setDateTo] = useState<string>(
    current.kind === "dateRange" ? current.to ?? "" : ""
  );

  // ---- build the conditions for OK ----
  let subs: reltab.SubExp[] | null = null; // null: no filter on this column
  let okDisabled = !usable;
  if (mode === "empty") {
    subs = nullFilter(columnId, true);
  } else if (mode === "notEmpty") {
    subs = nullFilter(columnId, false);
  } else if (kind === "text") {
    subs = selectionToSubExps(columnId, selection, exclude);
    if (subs !== null && subs.length === 0) okDisabled = true;
  } else if (kind === "number") {
    const a = parseNumber(num1);
    const b = parseNumber(num2);
    if (numOp === "between") {
      subs = a == null && b == null ? null : rangeFilter(columnId, "between", a ?? undefined, b ?? undefined);
      if ((num1.trim() !== "" && a == null) || (num2.trim() !== "" && b == null)) okDisabled = true;
    } else {
      subs = a == null ? null : rangeFilter(columnId, numOp, a);
      if (num1.trim() !== "" && a == null) okDisabled = true;
    }
  } else if (kind === "date") {
    const d = dateRangeFilter(columnId, dateFrom || null, dateTo || null);
    subs = d.length ? d : null;
    if (dateFrom && dateTo && dateFrom > dateTo) okDisabled = true;
  }
  const dateOrderError =
    mode === "main" &&
    kind === "date" &&
    !!dateFrom &&
    !!dateTo &&
    dateFrom > dateTo;
  if (current.kind === "other" && !touched) okDisabled = true;

  const handleOk = () => {
    if (okDisabled) return;
    onApply(setColumnFilter(filterExp, columnId, subs));
    onClose();
  };
  const handleClear = () => {
    onApply(setColumnFilter(filterExp, columnId, null));
    onClose();
  };

  // ---- position, outside click, Escape ----
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 2 });
  useLayoutEffect(() => {
    const el = ref.current;
    const h = el ? el.offsetHeight : 400;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = Math.min(anchor.left, vw - POPUP_WIDTH - 8);
    left = Math.max(8, left);
    let top = anchor.bottom + 2;
    if (top + h > vh - 8) top = Math.max(8, vh - h - 8);
    setPos({ left, top });
  }, [anchor, mode]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        // clicks inside Blueprint portals (select menus) belong to us too
        const t = e.target as HTMLElement;
        if (t.closest && t.closest(".bp4-portal")) return;
        // header icons toggle / switch the popup themselves
        if (t.classList && t.classList.contains("tad-hdr-filter")) return;
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  const hasFilter = current.kind !== "none";
  const displayName = schema.displayName(columnId);

  const modeOptions = [
    {
      value: "main",
      label:
        kind === "text"
          ? "Pilih nilai"
          : kind === "number"
          ? "Bandingkan angka"
          : kind === "date"
          ? "Rentang tanggal"
          : "Pilih jenis filter",
    },
    { value: "empty", label: "Kosong" },
    { value: "notEmpty", label: "Tidak kosong" },
  ];

  let body: JSX.Element | null = null;
  if (mode === "main") {
    if (kind === "text") {
      body = (
        <>
          <ValueChecklist
            dbc={dbc}
            sourceQuery={sourceQuery}
            columnId={columnId}
            selection={selection}
            onChange={touch(setSelection)}
            autoFocus
          />
          <Checkbox
            className="tad-cfp-exclude"
            checked={exclude}
            onChange={touch(() => setExclude(!exclude))}
            label="Kecualikan nilai terpilih"
          />
        </>
      );
    } else if (kind === "number") {
      body = (
        <div className="tad-cfp-range">
          <HTMLSelect
            value={numOp}
            onChange={touch((e: React.ChangeEvent<HTMLSelectElement>) =>
              setNumOp(e.target.value as RangeOp)
            )}
            options={(Object.keys(RANGE_OP_LABELS) as RangeOp[]).map((op) => ({
              value: op,
              label: RANGE_OP_LABELS[op],
            }))}
          />
          <InputGroup
            small
            autoFocus
            placeholder={numOp === "between" ? "dari" : "nilai"}
            value={num1}
            intent={num1.trim() !== "" && parseNumber(num1) == null ? "danger" : "none"}
            onChange={touch((e: React.ChangeEvent<HTMLInputElement>) =>
              setNum1(e.target.value)
            )}
            onKeyDown={(e) => e.key === "Enter" && handleOk()}
          />
          {numOp === "between" ? (
            <InputGroup
              small
              placeholder="sampai"
              value={num2}
              intent={num2.trim() !== "" && parseNumber(num2) == null ? "danger" : "none"}
              onChange={touch((e: React.ChangeEvent<HTMLInputElement>) =>
                setNum2(e.target.value)
              )}
              onKeyDown={(e) => e.key === "Enter" && handleOk()}
            />
          ) : null}
        </div>
      );
    } else if (kind === "date") {
      body = (
        <div className="tad-cfp-range">
          <label className="tad-cfp-label">Dari</label>
          <input
            className={Classes.INPUT + " " + Classes.SMALL}
            type="date"
            value={dateFrom}
            onChange={touch((e: React.ChangeEvent<HTMLInputElement>) =>
              setDateFrom(e.target.value)
            )}
            onKeyDown={(e) => e.key === "Enter" && handleOk()}
          />
          <label className="tad-cfp-label">Sampai</label>
          <input
            className={Classes.INPUT + " " + Classes.SMALL}
            type="date"
            value={dateTo}
            onChange={touch((e: React.ChangeEvent<HTMLInputElement>) =>
              setDateTo(e.target.value)
            )}
            onKeyDown={(e) => e.key === "Enter" && handleOk()}
          />
          {dateOrderError ? (
            <div className="tad-cfp-note tad-cfp-error">
              Tanggal "Dari" lebih besar dari "Sampai".
            </div>
          ) : null}
        </div>
      );
    } else {
      body = (
        <div className="tad-cfp-note">
          Untuk tipe kolom ini tersedia filter Kosong / Tidak kosong. Filter
          lain lewat panel Filter.
        </div>
      );
    }
  }

  const popup = (
    <div
      ref={ref}
      className={"tad-column-filter-popup " + Classes.ELEVATION_3}
      style={{ left: pos.left, top: pos.top, width: POPUP_WIDTH }}
      onMouseDown={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={`Filter kolom ${displayName}`}
    >
      <div className="tad-cfp-title" title={displayName}>
        Filter: {displayName}
      </div>
      {!usable ? (
        <Callout intent="warning" className="tad-cfp-callout">
          Panel Filter memakai "Any Of (OR)". Filter per kolom digabung dengan
          AND, jadi ubah dulu di panel Filter.
        </Callout>
      ) : current.kind === "other" ? (
        <Callout intent="primary" className="tad-cfp-callout">
          Kolom ini punya filter dari panel Filter: {current.description}.
          Pilih filter baru di bawah; OK akan menggantinya.
        </Callout>
      ) : null}
      <HTMLSelect
        className="tad-cfp-mode"
        fill
        value={mode}
        onChange={touch((e: React.ChangeEvent<HTMLSelectElement>) =>
          setMode(e.target.value as Mode)
        )}
        options={modeOptions}
      />
      {body}
      <div className="tad-cfp-buttons">
        <Button
          small
          minimal
          icon="filter-remove"
          disabled={!hasFilter || !usable}
          onClick={handleClear}
        >
          Hapus filter kolom ini
        </Button>
        <span className="tad-cfp-spacer" />
        <Button small onClick={onClose}>
          Batal
        </Button>
        <Button small intent="primary" disabled={okDisabled} onClick={handleOk}>
          OK
        </Button>
      </div>
    </div>
  );
  return ReactDOM.createPortal(popup, document.body);
};
