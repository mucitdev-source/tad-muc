import * as React from "react";
import * as reltab from "reltab";
import { AppState } from "../AppState";
// import type {Scalar} from '../reltab' // eslint-disable-line
import { Button, NumericInput } from "@blueprintjs/core";
import { StateRef } from "oneref";
import { render } from "react-dom";
import { useState } from "react";
import { ViewState } from "../ViewState";
import { defaultEvalQueryOptions } from "reltab";
import { Popover2 } from "@blueprintjs/popover2";
import { ChecklistSelection, ValueChecklist } from "./ValueChecklist";
type Option = { value: string; label: string };
const { col, constVal } = reltab;

const isListOp = (op: reltab.RelOp | null): boolean =>
  op === "IN" || op === "NOTIN";

/*
 * MUC: a row is only sent when its value fits the operator: an empty list
 * would become "IN ()" (SQL syntax error), NaN is refused by the query
 * validator, and a list for a text operator (or the reverse) crashed the UI.
 */
export const validRow = (
  columnId: string | null,
  op: reltab.RelOp | null,
  value: reltab.Scalar | Array<Option>,
  isNumericColumn = false
): boolean => {
  if (columnId == null || op == null) {
    return false;
  }
  if (reltab.opIsUnary(op)) {
    return true;
  }
  if (isListOp(op)) {
    return Array.isArray(value) && value.length > 0;
  }
  if (isNumericColumn) {
    return typeof value === "number" && Number.isFinite(value);
  }
  return typeof value === "string";
};

/** value to start with after switching from prevOp to nextOp */
export const valueAfterOpChange = (
  prevOp: reltab.RelOp | null,
  nextOp: reltab.RelOp | null,
  value: any
): any => {
  if (nextOp == null || reltab.opIsUnary(nextOp)) {
    return null;
  }
  if (isListOp(nextOp)) {
    return isListOp(prevOp) && Array.isArray(value) ? value : [];
  }
  // scalar operator: keep a scalar value, drop a list
  return Array.isArray(value) ? null : value;
};

const mkRelExp = (
  columnId: string,
  op: reltab.RelOp,
  value: reltab.Scalar | Option[]
): reltab.RelExp => {
  let ret;
  if (reltab.opIsUnary(op)) {
    ret = new reltab.UnaryRelExp(op as reltab.UnaryRelOp, reltab.col(columnId));
  } else {
    let expValue: any = value;
    if (op === "IN" || op === "NOTIN") {
      expValue = (value as Option[]).map((opt) => opt.value);
    }
    ret = new reltab.BinRelExp(
      op as reltab.BinRelOp,
      reltab.col(columnId),
      reltab.constVal(expValue)
    );
  }
  return ret;
};

export interface FilterEditorRowProps {
  appState: AppState;
  stateRef: StateRef<AppState>;
  schema: reltab.Schema;
  relExp: reltab.RelExp | null;
  onDeleteRow: () => void;
  onUpdate: (fe: reltab.RelExp | null) => void;
}

const getBinOpVal = (
  relExp: reltab.BinRelExp | reltab.UnaryRelExp | null
): any => {
  if (
    relExp &&
    relExp.expType === "BinRelExp" &&
    relExp.rhs.expType === "ConstVal"
  ) {
    return relExp.rhs.val;
  }
  return null;
};

const getExpVal = (
  relExp: reltab.BinRelExp | reltab.UnaryRelExp | null
): any => {
  if (relExp === null) return null;
  const op = relExp.op;
  const expVal = getBinOpVal(relExp);
  let value = expVal;
  if ((op === "IN" || op === "NOTIN") && expVal != null) {
    value = expVal.map((cv: any) => ({ value: cv, label: cv }));
  }
  return value;
};

export const FilterEditorRow: React.FunctionComponent<FilterEditorRowProps> = ({
  appState,
  stateRef,
  schema,
  relExp,
  onDeleteRow,
  onUpdate,
}: FilterEditorRowProps) => {
  const [columnId, setColumnId] = useState(relExp ? relExp.lhsCol() : null);
  const [op, setOp] = useState(relExp ? relExp.op : null);
  const [value, setValue] = useState(getExpVal(relExp));
  // remounts the (uncontrolled) number input when the value is reset
  const [inputGen, setInputGen] = useState(0);

  const isNumericCol = (cid: string | null): boolean =>
    cid != null &&
    schema.columnMetadata[cid] != null &&
    reltab.colIsNumeric(schema.columnType(cid));

  /* validate row and notify if valid */
  const handleUpdate = (
    nextColumnId: string | null,
    nextOp: reltab.RelOp | null,
    nextValue: reltab.Scalar | Option[]
  ) => {
    if (onUpdate) {
      if (validRow(nextColumnId, nextOp, nextValue, isNumericCol(nextColumnId))) {
        const relExp = mkRelExp(nextColumnId!, nextOp!, nextValue!);
        onUpdate(relExp);
      } else {
        onUpdate(null);
      }
    }
  };

  const handleColumnSelect = (event: any) => {
    const sval = event.target.value;
    const nextColumnId = sval === "" ? null : sval;
    setColumnId(nextColumnId);
    setOp(null);
    setValue(null);
    setInputGen((g) => g + 1);
    // MUC: the new column starts without operator and value (the old ones
    // were sent from the stale closure before)
    handleUpdate(nextColumnId, null, null);
  };

  const handleOpSelect = (event: any) => {
    const sval = event.target.value;
    const nextOp = sval === "" ? null : sval;
    const nextValue = valueAfterOpChange(op, nextOp, value);
    if (nextValue !== value) {
      setInputGen((g) => g + 1);
    }
    setOp(nextOp);
    setValue(nextValue);
    handleUpdate(columnId, nextOp, nextValue);
  };

  // TODO: nextValue can have a tighter type; look up API
  // to AsyncSelect
  const handleSelectChange = (nextValue: any) => {
    setValue(nextValue);
    handleUpdate(columnId, op, nextValue);
  };

  const handleNumericValueChange = (
    nextValue: number,
    nextValueAsString: string
  ) => {
    // MUC: empty box or text that is not a number -> no value (not NaN)
    const v =
      Number.isFinite(nextValue) && nextValueAsString.trim() !== ""
        ? nextValue
        : null;
    setValue(v);
    handleUpdate(columnId, op, v);
  };

  const handleValueChange = (nextValue: any) => {
    setValue(nextValue);
    handleUpdate(columnId, op, nextValue);
  };

  const handleDeleteRow = () => {
    if (onDeleteRow) {
      onDeleteRow();
    }
  };

  const columnChoices = schema.sortedColumns();
  const colOpts = columnChoices.map((cid) => (
    <option key={"filterRowColSel-" + cid} value={cid}>
      {schema.displayName(cid)}
    </option>
  ));
  const selectVal = columnId == null ? "" : columnId;
  const colSelect = (
    <div className="bp4-select filter-row-col-select">
      <select value={selectVal} onChange={(event) => handleColumnSelect(event)}>
        <option value="">Column...</option>
        {colOpts}
      </select>
    </div>
  );

  let opChoices: JSX.Element[] = [];
  let opDisabled = false;
  if (columnId != null) {
    const colType = schema.columnType(columnId);
    const ops = reltab.columnTypeOps(colType);
    opChoices = ops.map((opc, idx) => (
      <option key={"relop-" + idx} value={opc}>
        {reltab.opDisplayName(opc)}
      </option>
    ));
  } else {
    opDisabled = true;
  }
  const opVal = op === null ? "" : op;
  const opSelect = (
    <div className="bp4-select filter-row-op-select">
      <select
        value={opVal}
        disabled={opDisabled}
        onChange={(event) => handleOpSelect(event)}
      >
        <option value="">Operator...</option>
        {opChoices}
      </select>
    </div>
  );

  let valDisabled = columnId == null || op == null || !reltab.opIsBinary(op);

  let valInput: JSX.Element | null = null;
  if (columnId != null && schema.columnMetadata[columnId] != null) {
    if (isNumericCol(columnId) && !isListOp(op)) {
      const defaultValue =
        typeof value === "number" && Number.isFinite(value) ? value : "";
      valInput = (
        <NumericInput
          key={`num-${columnId}-${inputGen}`}
          onValueChange={handleNumericValueChange}
          placeholder="Value"
          disabled={valDisabled}
          defaultValue={defaultValue}
        />
      );
    }
    if (valInput == null) {
      const compVal = value ? value : ""; // eslint-disable-line
      if (isListOp(op)) {
        // Excel-style checklist (shared with the column header popup):
        // values with row counts, search, select all, paste a list.
        const selValues: string[] = Array.isArray(compVal)
          ? compVal.map((o: Option) => o.value)
          : [];
        const selection: ChecklistSelection = {
          base: "none",
          toggled: new Set(selValues),
          empty: false,
        };
        const summary =
          selValues.length === 0
            ? "Pilih nilai..."
            : `${selValues.length.toLocaleString("id-ID")} nilai: ` +
              selValues.slice(0, 3).join("; ") +
              (selValues.length > 3 ? "; …" : "");
        valInput = (
          <Popover2
            placement="bottom-start"
            minimal
            content={
              <div className="filter-editor-checklist">
                <ValueChecklist
                  dbc={appState.viewState.dbc}
                  sourceQuery={appState.viewState.baseQuery}
                  columnId={columnId}
                  selection={selection}
                  showEmpty={false}
                  allMeansEverything={false}
                  allowContainsMode={false}
                  autoFocus
                  onChange={(sel) =>
                    handleSelectChange(
                      Array.from(sel.toggled).map((v) => ({
                        value: v,
                        label: v,
                      }))
                    )
                  }
                />
              </div>
            }
          >
            <Button
              className="filter-editor-value filter-editor-in-button"
              small
              rightIcon="caret-down"
              title={selValues.join("\n")}
              text={summary}
            />
          </Popover2>
        );
      } else {
        valInput = (
          <input
            className="bp4-input filter-editor-value"
            type="text"
            placeholder="Value"
            disabled={valDisabled}
            value={typeof compVal === "string" ? compVal : String(compVal)}
            onChange={(e) => handleValueChange(e.target.value)}
            dir="auto"
          />
        );
      }
    }
  }

  const clearStyle: React.CSSProperties = { clear: "both" };
  return (
    <div className="filter-editor-row">
      <div className="filter-editor-row-predicate">
        {colSelect}
        {opSelect}
        {valInput}
      </div>
      <Button
        className="bp4-minimal"
        icon="delete"
        onClick={(e: any) => handleDeleteRow()}
      />
      <div id="clear" style={clearStyle} />
    </div>
  );
};
