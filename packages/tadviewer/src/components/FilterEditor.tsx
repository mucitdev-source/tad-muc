import * as React from "react";
import * as reltab from "reltab";
import { AppState } from "../AppState";
import { Button } from "@blueprintjs/core";
import { FilterEditorRow } from "./FilterEditorRow";
import { DelayedCalcFooter } from "./DelayedCalcFooter";
import { StateRef } from "oneref";
import { useState } from "react";
import { FilterExp, SubExp } from "reltab";
import { mergeableEqRows, mergeEqRows } from "../multiValueFilter";

type RefUpdater = (f: (s: AppState) => AppState) => void;

export interface FilterEditorProps {
  appState: AppState;
  stateRef: StateRef<AppState>;
  schema: reltab.Schema;
  filterExp: reltab.FilterExp | null;
  onCancel: () => void;
  onApply: (fe: reltab.FilterExp) => void;
  onDone: () => void;
}

const getOpArgs = (filterExp: FilterExp | null): (SubExp | null)[] => {
  if (filterExp === null) return [null];
  let { opArgs } = filterExp;
  if (!opArgs || opArgs.length === 0) {
    return [null];
  }
  return opArgs;
};

export const FilterEditor: React.FunctionComponent<FilterEditorProps> = ({
  appState,
  stateRef,
  schema,
  filterExp,
  onCancel,
  onApply,
  onDone,
}) => {
  const [op, setOp] = useState(filterExp != null ? filterExp.op : "AND");
  const [opArgs, setOpArgs] = useState(getOpArgs(filterExp));
  const [dirty, setDirty] = useState(false);
  // bumped after a merge so the rows re-read their (changed) conditions
  const [rowGen, setRowGen] = useState(0);

  const handleMerge = (group: { columnId: string; rows: number[] }) => {
    setOpArgs(mergeEqRows(opArgs, group));
    setRowGen((g) => g + 1);
    setDirty(true);
  };

  const handleAddRow = () => {
    setOpArgs(opArgs.concat(null));
    setDirty(true);
  };

  const handleDeleteRow = (idx: number) => {
    const nextOpArgs = opArgs.slice();
    delete nextOpArgs[idx]; // delete, not splice, to keep React keys correct
    setOpArgs(nextOpArgs);
    setDirty(true);
  };

  const handleOpChange = (nextOp: reltab.BoolOp) => {
    setOp(nextOp);
    setDirty(true);
  };

  const handleUpdateRow = (idx: number, re: reltab.RelExp | null) => {
    const nextOpArgs = opArgs.slice();
    nextOpArgs[idx] = re;
    setOpArgs(nextOpArgs);
    setDirty(true);
  };

  const handleApply = () => {
    const nnOpArgs: any = opArgs.filter((r) => r != null);
    const fe = new reltab.FilterExp(op, nnOpArgs);
    onApply(fe);
    setDirty(false);
  };

  const handleDone = () => {
    handleApply();
    onDone();
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    handleApply();
  };

  // "=" rows of one column joined with AND: offer to merge (shown after the last)
  const mergeGroups = mergeableEqRows(op, opArgs);
  const feRows = opArgs.map((re, idx) => {
    if (re != null && re.expType === "FilterExp") {
      // a grouped condition, e.g. a column filter "(c IN (...) OR c IS NULL)"
      // made from a column header: shown read-only, can be removed here or
      // edited from the column header.
      return (
        <div className="filter-editor-row" key={"fe-row-" + idx}>
          <div className="filter-editor-row-predicate filter-editor-row-group">
            <span className="bp4-text-muted">Filter kolom: </span>
            {re.toSqlWhere(reltab.DuckDBDialect)}
          </div>
          <Button
            className="bp4-minimal"
            icon="delete"
            onClick={(e: any) => handleDeleteRow(idx)}
          />
        </div>
      );
    }
    const group = mergeGroups.find((g) => g.rows[g.rows.length - 1] === idx);
    return (
      <React.Fragment key={"fe-row-" + idx + "-" + rowGen}>
        <FilterEditorRow
          appState={appState}
          stateRef={stateRef}
          schema={schema}
          relExp={re as reltab.BinRelExp | reltab.UnaryRelExp}
          onDeleteRow={() => handleDeleteRow(idx)}
          onUpdate={(re) => handleUpdateRow(idx, re)}
        />
        {group ? (
          <div className="filter-editor-merge-hint">
            <span>
              {`${schema.displayName(group.columnId)} tidak bisa sama dengan ${
                group.rows.length
              } nilai sekaligus, jadi hasilnya kosong.`}
            </span>
            <Button small text="Gabungkan" onClick={() => handleMerge(group)} />
          </div>
        ) : null}
      </React.Fragment>
    );
  });

  return (
    <form className="filter-editor" onSubmit={handleFormSubmit}>
      <div className="filter-editor-filter-pane">
        <div className="filter-editor-select-row">
          <div className="bp4-select bp4-minimal">
            <select
              value={op}
              onChange={(e) => handleOpChange(e.target.value as reltab.BoolOp)}
            >
              <option value="AND">All Of (AND)</option>
              <option value="OR">Any Of (OR)</option>
            </select>
          </div>
        </div>
        <div className="filter-editor-edit-section">
          <div className="filter-editor-scroll-pane">
            {feRows}
            <div className="filter-editor-row">
              <div className="filter-edit-add-row">
                <Button
                  className="bp4-minimal"
                  icon="add"
                  onClick={(e: any) => handleAddRow()}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <DelayedCalcFooter
        dirty={dirty}
        onCancel={onCancel}
        onApply={handleApply}
        onDone={handleDone}
      />
    </form>
  );
};
