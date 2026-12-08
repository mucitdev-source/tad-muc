import { ViewParams } from "./ViewParams";
import { ViewState } from "./ViewState";
import { AppState, ExportFormat } from "./AppState";
import * as reltab from "reltab";
import { Activity, ColumnListTypes } from "./components/defs";
import { Path, PathTree } from "aggtree";
import * as aggtree from "aggtree";
import { StateRef, update, mutableGet, awaitableUpdate_ } from "oneref";
import log from "loglevel";
import {
  DataSourcePath,
  DataSourceId,
  resolvePath,
  DataSourceConnection,
  and,
  col,
  constVal,
  NumericColumnHistogramData,
  SubExp,
  FilterExp,
} from "reltab";
import * as util from "./util";
import { subExpColumn } from "./columnFilter";
import { buildSearchFilter } from "./searchFilter";
import { QueryView } from "./QueryView";
import {
  applyColumnTypes,
  columnTypeChoice,
  ColumnTypesMap,
  dropTypeDependentSettings,
  isColumnTypeChoice,
  queryColumnsOf,
  sanitizeColumnTypes,
} from "./columnTypes";

/** base query / schema of the view: the data source's with type overrides applied */
const resolveBaseQuery = async (
  dbc: DataSourceConnection,
  rawBaseQuery: reltab.QueryExp,
  rawBaseSchema: reltab.Schema,
  columnTypes: ColumnTypesMap | undefined,
  showRecordCount: boolean
): Promise<{ baseQuery: reltab.QueryExp; baseSchema: reltab.Schema }> => {
  const types = columnTypes ?? {};
  if (Object.keys(types).length === 0) {
    return { baseQuery: rawBaseQuery, baseSchema: rawBaseSchema };
  }
  const baseQuery = applyColumnTypes(
    rawBaseQuery,
    queryColumnsOf(rawBaseSchema, showRecordCount),
    rawBaseSchema,
    types
  );
  const baseSchema = await aggtree.getBaseSchema(
    dbc,
    baseQuery,
    showRecordCount
  );
  return { baseQuery, baseSchema };
};

/**
 * MUC: treat a column as another data type (null: back to the type read from
 * the file). Filters, aggregate and format of that column are reset, since
 * they were made for the old type.
 */
// MUC: type changes run one after another, each starting from the state the
// previous one produced; otherwise changing column A and then quickly B
// computed B from the old types and dropped A.
let columnTypeQueue: Promise<void> = Promise.resolve();

export const setColumnType = (
  cid: string,
  sqlTypeName: string | null,
  stateRef: StateRef<AppState>
): Promise<void> => {
  const run = columnTypeQueue.then(() =>
    setColumnTypeNow(cid, sqlTypeName, stateRef)
  );
  columnTypeQueue = run.catch(() => {});
  return run;
};

const setColumnTypeNow = async (
  cid: string,
  sqlTypeName: string | null,
  stateRef: StateRef<AppState>
): Promise<void> => {
  const st = mutableGet(stateRef);
  const vs = st.viewState;
  if (!vs || !vs.rawBaseQuery || !vs.rawBaseSchema) return;
  const queryCols = queryColumnsOf(vs.rawBaseSchema, st.showRecordCount);
  if (!queryCols.includes(cid)) return;
  if (sqlTypeName !== null && !isColumnTypeChoice(sqlTypeName)) return;

  const nextTypes: ColumnTypesMap = { ...(vs.viewParams.columnTypes ?? {}) };
  const origType = vs.rawBaseSchema.columnType(cid).sqlTypeName;
  // a choice that converts to the file's own type (INTEGER on BIGINT, ...)
  // is the same as no override
  if (
    sqlTypeName === null ||
    sqlTypeName === origType ||
    columnTypeChoice(sqlTypeName)?.castTo === origType
  ) {
    delete nextTypes[cid];
  } else {
    nextTypes[cid] = sqlTypeName;
  }

  const { baseQuery, baseSchema } = await resolveBaseQuery(
    vs.dbc,
    vs.rawBaseQuery,
    vs.rawBaseSchema,
    nextTypes,
    st.showRecordCount
  );

  update(stateRef, (s: AppState): AppState => {
    const cur = s.viewState;
    // the view was replaced (another file opened) while the schema was fetched
    if (cur.rawBaseQuery !== vs.rawBaseQuery) return s;
    const vp = cur.viewParams;
    const { filterExp, aggMap } = dropTypeDependentSettings(
      vp.filterExp,
      vp.aggMap,
      cid
    );
    let nextVp = vp
      .set("columnTypes", nextTypes)
      .set("filterExp", filterExp)
      .set("aggMap", aggMap)
      .set("columnFormats", vp.columnFormats.delete(cid)) as ViewParams;
    // MUC: open pivot nodes below a re-typed pivot column hold values of the
    // old type; close them (keep the levels above that column)
    const pivotIdx = vp.vpivots.indexOf(cid);
    if (pivotIdx !== -1) {
      nextVp = nextVp.set(
        "openPaths",
        vp.openPaths.trimToDepth(pivotIdx)
      ) as ViewParams;
    }
    const nextVs = cur
      .set("baseQuery", baseQuery)
      .set("baseSchema", baseSchema)
      .set("viewParams", nextVp) as ViewState;
    return s.set("viewState", nextVs) as AppState;
  });
};

export async function initAppState(
  rtc: reltab.ReltabConnection,
  stateRef: StateRef<AppState>
): Promise<void> {
  const st = await awaitableUpdate_(
    stateRef,
    (st: AppState): AppState =>
      st.set("rtc", rtc).set("initialized", true) as AppState
  );
  console.log("initAppState: st: ", st.toJS());
}

export async function setActivity(
  activity: Activity,
  stateRef: StateRef<AppState>
) {
  await awaitableUpdate_(
    stateRef,
    (st: AppState) => st.set("activity", activity) as AppState
  );
}

export async function startAppLoadingTimer(
  stateRef: StateRef<AppState>
): Promise<void> {
  // hard to precisely type the path-dependent type of pathUpdater, so use any
  const ltUpdater = util.pathUpdater(stateRef, ["appLoadingTimer"]) as any;
  update(
    stateRef,
    (st: AppState): AppState =>
      st.set(
        "appLoadingTimer",
        st.appLoadingTimer.run(200, ltUpdater)
      ) as AppState
  );
}

export async function stopAppLoadingTimer(
  stateRef: StateRef<AppState>
): Promise<void> {
  update(
    stateRef,
    (st: AppState): AppState =>
      st.set("appLoadingTimer", st.appLoadingTimer.stop()) as AppState
  );
}

// replace current view in AppState with a query on the specified
// dataSource
export const setQueryView = async (
  stateRef: StateRef<AppState>,
  dsc: DataSourceConnection,
  sqlQuery: string,
  showColumnHistograms: boolean
): Promise<void> => {
  const appState = mutableGet(stateRef);

  // console.log("replaceCurrentView: queryTableName: ", dsPath, queryTableName);

  const baseQuery = reltab.sqlQuery(sqlQuery);
  const baseSchema = await aggtree.getBaseSchema(
    dsc,
    baseQuery,
    appState.showRecordCount
  );

  // start off with all columns displayed:
  const displayColumns = baseSchema.columns.slice();

  const openPaths = new PathTree();
  const initialViewParams = new ViewParams({
    displayColumns,
    openPaths,
    showColumnHistograms,
  });

  const viewState = new ViewState({
    dbc: dsc,
    baseSchema,
    baseQuery,
    rawBaseSchema: baseSchema,
    rawBaseQuery: baseQuery,
    viewParams: initialViewParams,
    initialViewParams,
  });

  // We explicitly set rather than merge() because merge
  // will attempt to deep convert JS objects to Immutables

  await awaitableUpdate_(
    stateRef,
    (st: AppState): AppState => st.set("viewState", viewState) as AppState
  );
};

export const replaceCurrentView = async (
  dsPath: DataSourcePath,
  stateRef: StateRef<AppState>,
  viewParams?: ViewParams
): Promise<void> => {
  console.log("*** replaceCurrentView: dsPath: ", dsPath);
  const appState = mutableGet(stateRef);

  const targetNode = await resolvePath(appState.rtc, dsPath);
  if (targetNode.isContainer) {
    await setActivity("DataSource", stateRef);
    return;
  }

  const dbc = await appState.rtc.connect(dsPath.sourceId);

  const { path } = dsPath;
  const baseTableName = path[path.length - 1];

  const windowTitle = baseTableName;

  const queryTableName = await dbc.getTableName(dsPath);

  // console.log("replaceCurrentView: queryTableName: ", dsPath, queryTableName);

  const rawBaseQuery = reltab.tableQuery(queryTableName);
  const rawBaseSchema = await aggtree.getBaseSchema(
    dbc,
    rawBaseQuery,
    appState.showRecordCount
  );

  // start off with all columns displayed:
  const displayColumns = rawBaseSchema.columns.slice();

  const openPaths = new PathTree();
  if (!viewParams) {
    viewParams = new ViewParams({
      displayColumns,
      openPaths,
    });
  } else {
    // column types saved in a .tad file: keep only known types of existing columns
    const queryCols = queryColumnsOf(rawBaseSchema, appState.showRecordCount);
    viewParams = viewParams.set(
      "columnTypes",
      sanitizeColumnTypes(viewParams.columnTypes, queryCols)
    ) as ViewParams;
  }
  const initialViewParams = viewParams;

  const { baseQuery, baseSchema } = await resolveBaseQuery(
    dbc,
    rawBaseQuery,
    rawBaseSchema,
    viewParams.columnTypes,
    appState.showRecordCount
  );

  const viewState = new ViewState({
    dbc,
    dsPath,
    baseSchema,
    baseQuery,
    rawBaseSchema,
    rawBaseQuery,
    viewParams,
    initialViewParams,
  });

  // We explicitly set rather than merge() because merge
  // will attempt to deep convert JS objects to Immutables

  await awaitableUpdate_(
    stateRef,
    (st: AppState): AppState => st.set("viewState", viewState) as AppState
  );
};

export const openDataSourcePath = async (
  path: DataSourcePath,
  stateRef: StateRef<AppState>,
  viewParams?: ViewParams
): Promise<void> => {
  const appState = mutableGet(stateRef);

  const modifiedViewParams =
    appState.viewState?.viewParams !== appState.viewState?.initialViewParams;

  if (modifiedViewParams) {
    setViewConfirmDialogOpen(true, path, stateRef, viewParams ?? null);
  } else {
    try {
      await startAppLoadingTimer(stateRef);
      await replaceCurrentView(path, stateRef, viewParams);
    } finally {
      stopAppLoadingTimer(stateRef);
    }
  }
};

// helper to hoist a ViewParams => ViewParams fn to an AppState => AppState
// Always resets the viewport
const vpUpdate =
  (f: (vp: ViewParams) => ViewParams) =>
  (s: AppState): AppState =>
    s.updateIn(["viewState", "viewParams"], (vpu: unknown) =>
      f(vpu as ViewParams)
    ) as AppState;

export const toggleShown = (
  cid: string,
  stateRef: StateRef<AppState>
): void => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.toggleShown(cid))
  );
};
export const toggleAllShown = (stateRef: StateRef<AppState>): void => {
  update(stateRef, (s) => {
    const schema = s.viewState.baseSchema;
    const viewParams = s.viewState.viewParams;
    const allShown = schema.columns.length === viewParams.displayColumns.length;
    const nextDisplayColumns = allShown ? [] : schema.columns;
    return vpUpdate(
      (viewParams) =>
        viewParams.set("displayColumns", nextDisplayColumns) as ViewParams
    )(s);
  });
};
export const togglePivot = (
  cid: string,
  stateRef: StateRef<AppState>
): void => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.togglePivot(cid))
  );
};
export const toggleSort = (cid: string, stateRef: StateRef<AppState>): void => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.toggleSort(cid))
  );
};
export const setSortDir = (
  cid: string,
  asc: boolean,
  stateRef: StateRef<AppState>
): void => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.setSortDir(cid, asc))
  );
};
export const toggleShowRoot = (stateRef: StateRef<AppState>): void => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) =>
        viewParams.set("showRoot", !viewParams.showRoot) as ViewParams
    )
  );
};
export const setShowColumnHistograms = (
  stateRef: StateRef<AppState>,
  showColumnHistograms: boolean
): void => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) =>
        viewParams.set(
          "showColumnHistograms",
          showColumnHistograms
        ) as ViewParams
    )
  );
};
export const toggleShowColumnHistograms = (
  stateRef: StateRef<AppState>
): void => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) =>
        viewParams.set(
          "showColumnHistograms",
          !viewParams.showColumnHistograms
        ) as ViewParams
    )
  );
};

export const reorderColumnList = (dstProps: any, srcProps: any) => {
  console.log("reorderColumnList: ", dstProps, srcProps);

  if (dstProps.columnListType !== srcProps.columnListType) {
    console.log("mismatched column list types, ignoring...");
    return;
  }

  const fieldKey = dstProps.columnListType;
  const isSortKey = fieldKey === ColumnListTypes.SORT;
  update(
    dstProps.stateRef,
    vpUpdate((viewParams) => {
      let colList = viewParams.get(fieldKey).slice();

      if (isSortKey) {
        const srcSortKey = srcProps.rowData;
        const srcIndex = colList.findIndex((k: any) => k[0] === srcSortKey[0]);

        if (srcIndex === -1) {
          return viewParams;
        } // remove source from its current position:

        colList.splice(srcIndex, 1);
        const dstSortKey = dstProps.rowData;
        const dstIndex = colList.findIndex((k: any) => k[0] === dstSortKey[0]);

        if (dstIndex === -1) {
          return viewParams;
        }

        colList.splice(dstIndex, 0, srcSortKey);
        return viewParams.set(fieldKey, colList) as ViewParams;
      } else {
        const srcColumnId = srcProps.rowData;
        const srcIndex = colList.indexOf(srcColumnId);

        if (srcIndex === -1) {
          return viewParams;
        } // remove source from its current position:

        colList.splice(srcIndex, 1);
        const dstColumnId = dstProps.rowData;
        const dstIndex = colList.indexOf(dstColumnId);

        if (dstIndex === -1) {
          return viewParams;
        }

        colList.splice(dstIndex, 0, srcColumnId);

        if (fieldKey === "vpivots") {
          // evil hack
          return viewParams.setVPivots(colList);
        } else {
          return viewParams.set(fieldKey, colList) as ViewParams;
        }
      }
    })
  );
};
/*
 * single column version of setting sort key
 * (until we implement compound sort keys)
 */

export const setSortKey = (
  sortKey: Array<[string, boolean]>,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (st: AppState): AppState => {
    const nextSt = vpUpdate(
      (viewParams) => viewParams.set("sortKey", sortKey) as ViewParams
    )(st);
    return nextSt;
  });
};

export const setColumnOrder = (
  displayColumns: Array<string>,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) =>
        viewParams.set("displayColumns", displayColumns) as ViewParams
    )
  );
};

export const openPath = (path: Path, stateRef: StateRef<AppState>) => {
  log.info("openPath: opening path: ", path);
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.openPath(path))
  );
};

export const closePath = (path: Path, stateRef: StateRef<AppState>) => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.closePath(path))
  );
};

export const setAggFn = (
  cid: string,
  aggFn: reltab.AggFn,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.setAggFn(cid, aggFn))
  );
};

export const updateViewport = (
  top: number,
  bottom: number,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    (st) =>
      st.update(
        "viewState",
        (vs) =>
          vs!.set("viewportTop", top).set("viewportBottom", bottom) as ViewState
      ) as AppState
  );
};

export const setDefaultFormatOptions = (
  colType: string,
  opts: any,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) =>
        viewParams.setIn(["defaultFormats", colType], opts) as ViewParams
    )
  );
};

export const setColumnFormatOptions = (
  cid: string,
  opts: any,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.setColumnFormat(cid, opts))
  );
};

export const setShowHiddenCols = (
  show: boolean,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate(
      (viewParams) => viewParams.set("showHiddenCols", show) as ViewParams
    )
  );
};

export const setExportBeginDialogOpen = (
  openState: boolean,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s) => s.set("exportBeginDialogOpen", openState));
};

export const setExportProgressDialogOpen = (
  openState: boolean,
  exportPathBaseName: string,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s) => {
    let ns = s
      .set("exportProgressDialogOpen", openState)
      .set("exportPathBaseName", exportPathBaseName) as AppState;
    // MUC: a new export starts at 0% (not at the 100% of the previous one)
    if (openState) ns = ns.set("exportPercent", 0) as AppState;
    return ns;
  });
};
export const setExportFormat = (
  exportFormat: ExportFormat,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s) => s.set("exportFormat", exportFormat));
};

export const setExportPath = (
  exportPath: string,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s) => s.set("exportPath", exportPath));
};

export const setViewConfirmDialogOpen = (
  openState: boolean,
  path: DataSourcePath | null,
  stateRef: StateRef<AppState>,
  viewParams: ViewParams | null = null
) => {
  update(
    stateRef,
    (s) =>
      s
        .set("viewConfirmDialogOpen", openState)
        .set("viewConfirmSourcePath", path)
        .set("viewConfirmViewParams", viewParams) as AppState
  );
};

export const setExportProgress = (
  percentComplete: number,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s) => s.set("exportPercent", percentComplete) as AppState);
};

export const setFilter = (
  fe: reltab.FilterExp,
  stateRef: StateRef<AppState>
) => {
  update(
    stateRef,
    vpUpdate((viewParams) => viewParams.set("filterExp", fe) as ViewParams)
  );
};

export const setHistogramBrushFilter = (
  colId: string,
  range: [number, number] | null,
  stateRef: StateRef<AppState>
) => {
  let baseFE: FilterExp;
  if (range !== null) {
    const appState = mutableGet(stateRef);
    const prevFE = appState.viewState.viewParams.filterExp;
    // ensure that prevFE is either null or a top-level "AND" operator:
    if (prevFE != null) {
      if (prevFE.op !== "AND") {
        log.info(
          "setHistogramBrushFilter: unexpected structure for current filter expression, ignoring brush filter"
        );
        return;
      }
      // drop any previous mentions of colId from the filter expression:
      // MUC: also grouped conditions on that column (header popup filters
      // such as "(c IN (...) OR c IS NULL)") and IS NULL conditions
      const cleanOpArgs = prevFE.opArgs.filter(
        (subExp: SubExp) => subExpColumn(subExp) !== colId
      );
      baseFE = new FilterExp("AND", cleanOpArgs);
    } else {
      baseFE = and();
    }
    const nextFE = baseFE
      .ge(col(colId), constVal(range[0]))
      .le(col(colId), constVal(range[1]));
    update(
      stateRef,
      vpUpdate(
        (viewParams) => viewParams.set("filterExp", nextFE) as ViewParams
      )
    );
  }
};

export const setHistogramBrushRange = (
  colId: string,
  range: [number, number] | null,
  stateRef: StateRef<AppState>
) => {
  if (range !== null) {
    update(
      stateRef,
      (st: AppState): AppState =>
        st.updateIn(["viewState", "queryView"], (qvu: unknown) => {
          const oldQueryView = qvu as QueryView;
          const oldHistData = oldQueryView.histoMap[colId];
          const newHistData: NumericColumnHistogramData = {
            ...oldHistData,
            brushMinVal: range[0],
            brushMaxVal: range[1],
          };
          const newHistoMap = {
            ...oldQueryView.histoMap,
            [colId]: newHistData,
          };
          const newQueryView = oldQueryView.set("histoMap", newHistoMap);
          return newQueryView;
        }) as AppState
    );
  }
};

/*
 * TODO: dead code?
export const ensureDistinctColVals = (colId: string, stateRef: StateRef<AppState>) => {
  update(stateRef, appState => {
    const updSet = appState.requestedColumnVals.add(colId);
    return appState.set("requestedColumnVals", updSet);
  });
};
*/

/**
 * MUC: Ctrl+F search over `columnId` (null: every column shown). The search
 * filters the view like a filter row but is kept apart from filterExp.
 */
export const setSearch = (
  text: string,
  columnId: string | null,
  stateRef: StateRef<AppState>
) => {
  update(stateRef, (s: AppState): AppState => {
    const vs = s.viewState;
    if (vs == null || vs.baseSchema == null) return s;
    const vp = vs.viewParams;
    const cols = columnId != null ? [columnId] : vp.displayColumns;
    const searchExp = buildSearchFilter(vs.baseSchema, cols, text);
    if (searchExp === null && vp.searchExp === null) {
      return vp.searchText === text
        ? s
        : (s.setIn(["viewState", "viewParams", "searchText"], text) as AppState);
    }
    return vpUpdate(
      (p) => p.set("searchExp", searchExp).set("searchText", text) as ViewParams
    )(s);
  });
};

/** MUC: turn the current search into a regular (saved) filter condition */
export const searchToFilter = (stateRef: StateRef<AppState>) => {
  update(
    stateRef,
    vpUpdate((vp) =>
      vp.searchExp == null
        ? vp
        : (vp
            .set("filterExp", vp.effectiveFilterExp())
            .set("searchExp", null)
            .set("searchText", "") as ViewParams)
    )
  );
};
