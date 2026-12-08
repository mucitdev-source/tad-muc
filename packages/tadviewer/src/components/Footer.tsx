import * as React from "react";
import * as reltab from "reltab";
import * as actions from "../actions";
import { FilterEditor } from "./FilterEditor";
import { AppState } from "../AppState";
import { ViewState } from "../ViewState";
import { StateRef } from "oneref";
import { useState } from "react";
import { getDefaultDialect } from "reltab";
import { OPEN_SEARCH_EVENT } from "./SearchBar";

export interface FooterProps {
  appState: AppState;
  stateRef: StateRef<AppState>;
  onFilter?: (filterExp: reltab.FilterExp) => void;
  rightFooterSlot?: JSX.Element;
}

export const Footer: React.FunctionComponent<FooterProps> = (
  props: FooterProps
) => {
  const { appState, stateRef, rightFooterSlot = undefined, onFilter } = props;
  const [expanded, setExpanded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [prevFilter, setPrevFilter] = useState<reltab.FilterExp | null>(null);

  // console.log("Footer: ", appState.toJS());

  const viewState = appState.viewState;

  const setExpandedState = (nextState: boolean) => {
    if (nextState && !dirty) {
      // snap current filter into prevFilter:
      setExpanded(nextState);
      setPrevFilter(viewState.viewParams.filterExp);
      setDirty(true);
    } else {
      setExpanded(nextState);
    }
  };

  const handleFilterButtonClicked = (event: any) => {
    event.preventDefault();
    const nextState = !expanded;
    setExpandedState(nextState);
  };

  const handleFilterCancel = () => {
    // restore previous filter:
    const fe = prevFilter || new reltab.FilterExp();
    actions.setFilter(fe, stateRef);
    setExpandedState(false);
    setDirty(false);
    setPrevFilter(null);
  };

  const handleFilterApply = (filterExp: reltab.FilterExp) => {
    lastAppliedRef.current = filterExp;
    actions.setFilter(filterExp, stateRef);
    onFilter?.(filterExp);
  };

  const handleFilterDone = () => {
    setExpandedState(false);
    setDirty(false);
    setPrevFilter(null);
  };

  const filterExp = appState.viewState.viewParams.filterExp;
  // MUC: show literals as DuckDB (the engine actually used) writes them
  const filterStr = filterExp.toSqlWhere(reltab.DuckDBDialect);

  // Keep the open editor in sync with filters set elsewhere (column header
  // popups): re-create it when the filter changes from outside.
  const lastAppliedRef = React.useRef<reltab.FilterExp | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  React.useEffect(() => {
    if (filterExp !== lastAppliedRef.current) {
      setEditorKey((k) => k + 1);
    }
  }, [filterExp]);

  const expandClass = expanded ? "footer-expanded" : "footer-collapsed";

  const editorComponent = expanded ? (
    <FilterEditor
      key={editorKey}
      appState={appState}
      stateRef={stateRef}
      schema={viewState.baseSchema}
      filterExp={filterExp}
      onCancel={handleFilterCancel}
      onApply={handleFilterApply}
      onDone={handleFilterDone}
    />
  ) : null;

  let rowCountBlock = null;
  const queryView = appState.viewState.queryView;
  if (queryView) {
    const numFmt = (num: number) =>
      num.toLocaleString("id-ID", { useGrouping: true });

    const { rowCount, baseRowCount, filterRowCount } = queryView;
    const isPivoted = viewState.viewParams.vpivots.length > 0;
    // "X dari Y baris" once a filter is active (as in Excel's status bar)
    let rcStr =
      filterRowCount !== baseRowCount
        ? `${numFmt(filterRowCount)} dari ${numFmt(baseRowCount)} baris`
        : `${numFmt(baseRowCount)} baris`;
    if (isPivoted && rowCount !== filterRowCount) {
      rcStr += ` (${numFmt(rowCount)} baris pivot)`;
    }
    rowCountBlock = (
      <div className="footer-block">
        <span className="footer-value">{rcStr}</span>
      </div>
    );
  }
  return (
    <div className={"footer " + expandClass}>
      <div className="footer-top-row">
        <div className="footer-filter-block">
          <a onClick={(event) => handleFilterButtonClicked(event)} tabIndex={0}>
            Filter
          </a>
          <a
            className="footer-search-link"
            title="Cari di seluruh tabel (Ctrl+F)"
            tabIndex={0}
            onClick={() => window.dispatchEvent(new Event(OPEN_SEARCH_EVENT))}
            onKeyDown={(e) => {
              if (e.key === "Enter") window.dispatchEvent(new Event(OPEN_SEARCH_EVENT));
            }}
          >
            Cari
          </a>
          <span className="filter-summary"> {filterStr}</span>
        </div>
        <div className="footer-right-block">
          {rowCountBlock}
          {rightFooterSlot}
        </div>
      </div>
      {editorComponent}
    </div>
  );
};
