/**
 *
 * A DataGrid component, implemented using SlickGrid.
 *
 * This is a refactor of the original GridPane that decouples SlickGrid from Tad. The goal is to define a virtual DataGrid React
 * component that does not have any Tad or SlickGrid details in the
 */
// for debugging resize handler:
// import $ from 'jquery'
import _ from "lodash";
import * as React from "react";

/* /// <reference path="slickgrid-es6.d.ts"> */
import {
  Button,
  Classes,
  ContextMenu,
  Dialog,
  Menu,
  MenuItem,
  ProgressBar,
  ResizeSensor,
  Toaster,
} from "@blueprintjs/core";
import * as he from "he";
import { useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import * as reltab from "reltab";
import { ColumnType, NumericColumnHistogramData } from "reltab";
import * as SlickGrid from "slickgrid-es6";
import {
  VictoryAxis,
  VictoryBar,
  VictoryBrushContainer,
  VictoryChart,
} from "victory";
import { CellFormatter } from "../FormatOptions";
import { DataRow, PagedDataView } from "../PagedDataView";
import { LoadingModal } from "./LoadingModal";
import { Cell } from "./SelectionChangeData";
import { SimpleClipboard } from "./SimpleClipboard";
import {
  buildTsvFromQuery,
  CLIPBOARD_MAX_CHARS,
  CopyColumn,
  CopyProgress,
  CopyTooBigReason,
  EXCEL_MAX_DATA_ROWS,
  headerRow,
  rawCellText,
  tsvRow,
} from "../tableCopy";

const { Slick } = SlickGrid;
const { Plugins } = SlickGrid as any;
const { CellRangeSelector, CellSelectionModel, CellCopyManager, AutoTooltips } =
  Plugins;

export type OpenURLFn = (url: string) => void;

/*
 * MUC: SlickGrid / aggtree helper columns. Upstream treated every column
 * whose name starts with "_" as internal, so data columns such as _kode or
 * _amount were left out of quick copy, had no header filter and vanished
 * after a column drag. A column of the data itself (userColumns) is never
 * internal.
 */
const INTERNAL_GRID_COLUMNS = new Set([
  "_id",
  "_parentId",
  "_pivot",
  "_depth",
  "_isLeaf",
  "_isOpen",
  "_isRoot",
]);
export const isInternalGridColumn = (
  colId: string,
  userColumns?: ReadonlySet<string> | null
): boolean => {
  if (userColumns != null && userColumns.has(colId)) return false;
  return (
    INTERNAL_GRID_COLUMNS.has(colId) ||
    /^_path\d+$/.test(colId) ||
    /^_sortVal_\d+(_\d+)?$/.test(colId)
  );
};

const userColumnSet = (props: DataGridProps): Set<string> =>
  new Set(props.baseColumns ?? props.displayColumns ?? []);

/** focus or an open popup/dialog means keyboard shortcuts are not ours */
const OVERLAY_SELECTOR =
  ".bp4-dialog, .bp4-popover2, .bp4-popover, .tad-column-filter-popup";
export const overlayActive = (target: EventTarget | null): boolean => {
  const inOverlay = (el: any) =>
    el != null && typeof el.closest === "function" && el.closest(OVERLAY_SELECTOR) != null;
  if (inOverlay(target) || inOverlay(document.activeElement)) return true;
  return (
    document.querySelector(".tad-column-filter-popup") != null ||
    document.querySelector(".bp4-overlay-open .bp4-dialog") != null
  );
};

let divCounter = 0;

const genContainerId = (): string => `epGrid${divCounter++}`;

const baseGridOptions = {
  multiColumnSort: true,
  headerRowHeight: 80,
};

const INDENT_PER_LEVEL = 15; // pixels

const calcIndent = (depth: number): number => INDENT_PER_LEVEL * depth;

/*
 * Formatter for cells in pivot column
 */
const groupCellFormatter = (
  row: any,
  cell: any,
  value: any,
  columnDef: any,
  item: any
) => {
  const toggleCssClass = "slick-group-toggle";
  const toggleExpandedCssClass = "expanded";
  const toggleCollapsedCssClass = "collapsed";
  const groupTitleCssClass = "slick-group-title";

  var indentation = calcIndent(item._depth) + "px";

  // We could consider using the text formatter from ViewParams here, but
  // for now let's just use he.encode() to ensure reasonable escaping
  // of special characters and avoid any HTML / JS injection issues:
  var pivotStr = item._pivot == null ? "" : he.encode(item._pivot);

  const expandClass = !item._isLeaf
    ? item._isOpen
      ? toggleExpandedCssClass
      : toggleCollapsedCssClass
    : "";
  const ret = `
<span class='${toggleCssClass} ${expandClass}' style='margin-left: ${indentation}'>
</span>
<span class='${groupTitleCssClass}' level='${item._depth}'>${pivotStr}</span>`;
  return ret;
};

// scan table data to make best effort at initial column widths
const MINCOLWIDTH = 60;
const MAXCOLWIDTH = 330;

const CHAR_WIDTH = 7.0; // max width of a character in the font used

// TODO: use real font metrics:
const measureStringWidth = (s: string): number => 8 + CHAR_WIDTH * s.length;
// header filter icon (.tad-hdr-filter) plus its gap
const HEADER_FILTER_ICON_WIDTH = 20;
const measureHeaderStringWidth = (s: string): number =>
  24 + HEADER_FILTER_ICON_WIDTH + CHAR_WIDTH * s.length;

// get column width for specific column:
const getColWidth = (
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  dataView: PagedDataView,
  cnm: string
) => {
  const { schema } = dataView;
  let sf: (val: any) => string;
  // MUC: index 0 (the first column) is a valid index too
  if (schema.columnIndex(cnm) != null) {
    const cf = getColumnFormatter(schema, cnm);
    sf = (val: any) => cf(val) ?? String(val);
  } else {
    sf = (val: any) => String(val);
  }
  let colWidth;
  const offset = dataView.getOffset();
  const limit = offset + dataView.getItemCount();
  for (var i = offset; i < limit; i++) {
    var row = dataView.getItem(i);
    var cellVal = row![cnm];
    var cellWidth = MINCOLWIDTH;
    if (cellVal) {
      cellWidth = measureStringWidth(sf(cellVal));
    }
    if (cnm === "_pivot") {
      cellWidth += calcIndent(row!._depth + 2);
    }
    colWidth = Math.min(
      MAXCOLWIDTH,
      Math.max(colWidth || MINCOLWIDTH, cellWidth)
    );
  }
  const displayName = dataView.schema.displayName(cnm);
  const headerStrWidth = measureHeaderStringWidth(displayName);
  colWidth = Math.min(
    MAXCOLWIDTH,
    Math.max(colWidth || MINCOLWIDTH, headerStrWidth)
  );
  return colWidth;
};

type ColWidthMap = { [cid: string]: number };

function getInitialColWidthsMap(
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  dataView: PagedDataView
): ColWidthMap {
  // let's approximate the column width:
  var colWidths: ColWidthMap = {};
  var nRows = dataView.getLength();
  if (nRows === 0) {
    return {};
  }
  const initRow = dataView.getItem(0);
  for (let cnm in initRow) {
    colWidths[cnm] = getColWidth(getColumnFormatter, dataView, cnm);
  }

  return colWidths;
}

/*
 * Construct map of SlickGrid column descriptors from base schema
 * and column width info
 *
 * Map should contain entries for all column ids
 */
const mkSlickColMap = (
  schema: reltab.Schema,
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  getColumnCssClassName: (schema: reltab.Schema, cid: string) => string | null,
  pivotColumnDisplayName: string,
  colWidths: ColWidthMap
) => {
  let slickColMap: any = {};

  // hidden columns:
  slickColMap["_id"] = { id: "_id", field: "_id", name: "_id" };
  slickColMap["_parentId"] = {
    id: "_parentId",
    field: "_parentId",
    name: "_parentId",
  };
  for (let colId of schema.columns) {
    let cmd = schema.columnMetadata[colId];
    if (!cmd) {
      console.error("could not find column metadata for ", colId, schema);
    }
    let ci: any = {
      id: colId,
      field: colId,
      cssClass: "",
      name: "",
      formatter: null,
    };
    if (colId === "_pivot") {
      ci.cssClass = "pivot-column";
      ci.name = he.encode(pivotColumnDisplayName);
      ci.toolTip = he.encode(pivotColumnDisplayName);
      ci.formatter = groupCellFormatter;
    } else {
      var displayName = cmd.displayName || colId;
      ci.name = he.encode(displayName);
      ci.toolTip = he.encode(displayName);
      ci.sortable = true;
      const ff = getColumnFormatter(schema, colId);
      const cellClass = getColumnCssClassName(schema, colId);
      if (cellClass != null) {
        ci.cssClass = cellClass;
      }
      ci.formatter = (
        row: any,
        cell: any,
        value: any,
        columnDef: any,
        item: any
      ) => (ff as any)(value);
    }
    ci.width = colWidths[colId];
    slickColMap[colId] = ci;
  }
  return slickColMap;
};

interface NumericColumnHistogramProps {
  histData: NumericColumnHistogramData;
  colType: ColumnType;
  onHistogramBrushRange?: (
    colId: string,
    range: [number, number] | null
  ) => void;
  onHistogramBrushFilter?: (
    colId: string,
    range: [number, number] | null
  ) => void;
}

// MUC: the string "e" trick returned NaN for values like 1e-7
export function round(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}
const NumericColumnHistogram = ({
  colType,
  histData,
  onHistogramBrushRange,
  onHistogramBrushFilter,
}: NumericColumnHistogramProps) => {
  const {
    colId,
    binWidth,
    niceMinVal,
    niceMaxVal,
    binData,
    brushMinVal,
    brushMaxVal,
  } = histData;
  const chartData = binData.map((count: number, binIndex: number) => ({
    binMid: niceMinVal + (binIndex + 0.5) * binWidth,
    count,
  }));
  const fmtOpts = {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
    useGrouping: true,
  };

  const handleBrush = (brushInfo: any) => {
    onHistogramBrushRange?.(colId, brushInfo.x);
  };
  const handleBrushEnd = (brushInfo: any) => {
    let [minVal, maxVal] = brushInfo.x;
    if (colType.kind === "integer") {
      minVal = Math.round(minVal);
      maxVal = Math.round(maxVal);
    } else {
      minVal = round(minVal, 2);
      maxVal = round(maxVal, 2);
    }
    onHistogramBrushFilter?.(colId, [minVal, maxVal]);
  };

  return (
    <VictoryChart
      padding={60}
      domain={{ x: [niceMinVal, niceMaxVal + binWidth * 2] }}
      containerComponent={
        <VictoryBrushContainer
          responsive={true}
          brushDimension="x"
          brushDomain={{ x: [brushMinVal, brushMaxVal] }}
          onBrushDomainChange={handleBrush}
          onBrushDomainChangeEnd={handleBrushEnd}
        />
      }
    >
      <VictoryAxis
        tickValues={[niceMinVal, niceMaxVal]}
        tickFormat={(tick: number) => tick.toLocaleString(undefined, fmtOpts)}
        style={{
          axis: { stroke: "none" },
          tickLabels: { fontSize: 40 },
        }}
      />
      <VictoryAxis
        dependentAxis
        tickCount={2}
        style={{
          axis: { stroke: "none" },
          tickLabels: { fontSize: 40 },
        }}
      />
      <VictoryBar
        style={{ data: { fill: "rgb(25, 118, 210)" } }}
        data={chartData}
        x="binMid"
        y="count"
      />
    </VictoryChart>
  );
};

const getGridOptions = ({ showColumnHistograms, histoMap }: DataGridProps) => {
  const histoCount = histoMap ? Object.keys(histoMap).length : 0;

  const showHeaderRow = showColumnHistograms && histoCount > 0;
  const gridOptions = {
    ...baseGridOptions,
    showHeaderRow,
  };
  return gridOptions;
};

/** A rectangular cell range, as SlickGrid's Slick.Range */
export interface GridRange {
  fromRow: number;
  toRow: number;
  fromCell: number;
  toCell: number;
}

/**
 * Copy entry points handed to the SlickGrid event handlers. They are created
 * once per grid but always act on the latest props (via a ref).
 */
interface CopyApi {
  /** Ctrl+C / Copy menu: copy the current selection (all + header if the
   * whole table is selected). */
  copySelection: () => void;
  copyRange: (range: GridRange, withHeader: boolean) => void;
  copyTable: () => void;
  selectAll: () => void;
}

/** Column header filter icon callbacks (latest props, via a ref). */
interface HeaderFilterApi {
  /** "none": no icon; "disabled": icon shown but inactive (pivot column) */
  filterState: (colId: string) => "none" | "disabled" | "off" | "on";
  open: (colId: string, rect: DOMRect) => void;
}

/** True if keyboard focus is in a text field, where Ctrl+C / Ctrl+A belong
 * to the field and not to the grid. */
export const isEditableTarget = (el: Element | null | undefined): boolean => {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return false;
};

/* Create grid from the specified set of columns */
const createGrid = (
  containerId: string,
  columns: any,
  dataView: any,
  props: DataGridProps,
  copyApi: CopyApi,
  headerFilterApi: HeaderFilterApi,
  getProps: () => DataGridProps
): { grid: any; dispose: () => void } => {
  const {
    histoMap,
    onViewportChanged,
    onHistogramBrushRange,
    onHistogramBrushFilter,
    onSetSortKey,
    onGridClick,
    onGridSelectionChange,
    onSetColumnOrder,
    sortKey,
    clipboard,
    openURL,
    embedded,
  } = props;

  const gridOptions = getGridOptions(props);
  let grid = new Slick.Grid(`#${containerId}`, dataView, columns, gridOptions);

  const selectionModel = new CellSelectionModel();
  grid.setSelectionModel(selectionModel);
  selectionModel.onSelectedRangesChanged.subscribe((e: any, args: any) => {
    // MUC: SlickGrid sends an empty list when the selection is cleared
    if (!args || args.length === 0 || args[0] == null) return;
    const { fromCell, toCell, fromRow, toRow } = args[0];

    const selectedColumns = grid
      .getColumns()
      .slice(fromCell, toCell + 1)
      .map((col: any) => col.id);

    let items = [];
    const gridCols = grid.getColumns();
    const gridData = grid.getData();

    // Only rows that are loaded in the PagedDataView can be reported here;
    // a Ctrl+A selection of a large table must not walk a million rows.
    const pageStart: number = gridData.getOffset?.() ?? fromRow;
    const pageEnd: number =
      pageStart + (gridData.getItemCount?.() ?? toRow - fromRow + 1) - 1;
    const loadedFrom = Math.max(fromRow, pageStart);
    const loadedTo = Math.min(toRow, pageEnd);
    for (let row = loadedFrom; row <= loadedTo; row++) {
      const rowData = gridData.getItem(row);
      if (rowData == null) continue;
      const selectedDataInRow = [];
      for (let col = fromCell; col <= toCell; col++) {
        const cid = gridCols[col].id;
        selectedDataInRow.push(rowData[cid]);
      }
      items.push(selectedDataInRow);
    }

    onGridSelectionChange?.(
      { row: fromRow, column: fromCell },
      { row: toRow, column: toCell },
      selectedColumns,
      items
    );
  });

  const copyManager = new CellCopyManager();
  grid.registerPlugin(copyManager);
  grid.registerPlugin(new AutoTooltips({ enableForCells: true }));

  copyManager.onCopyCells.subscribe((e: any, args: any) => {
    copyApi.copySelection();
  });

  grid.onContextMenu.subscribe((e: any) => {
    e.preventDefault();
    const cell = grid.getCellFromEvent(e);
    let ranges: GridRange[] = grid.getSelectionModel().getSelectedRanges();
    let range: GridRange | null = ranges && ranges.length ? ranges[0] : null;
    if (
      cell &&
      (range == null ||
        cell.row < range.fromRow ||
        cell.row > range.toRow ||
        cell.cell < range.fromCell ||
        cell.cell > range.toCell)
    ) {
      // like Excel: right-click outside the selection selects that cell
      range = {
        fromRow: cell.row,
        toRow: cell.row,
        fromCell: cell.cell,
        toCell: cell.cell,
      };
      grid
        .getSelectionModel()
        .setSelectedRanges([
          new Slick.Range(cell.row, cell.cell, cell.row, cell.cell),
        ]);
    }
    const menu = (
      <Menu>
        <MenuItem
          icon="duplicate"
          text="Copy"
          label="Ctrl+C"
          disabled={range == null}
          onClick={() => range && copyApi.copyRange(range, false)}
        />
        <MenuItem
          icon="th-derived"
          text="Copy dengan header"
          disabled={range == null}
          onClick={() => range && copyApi.copyRange(range, true)}
        />
        <MenuItem
          icon="th"
          text="Copy tabel + header"
          label="Ctrl+Shift+C"
          onClick={() => copyApi.copyTable()}
        />
      </Menu>
    );
    ContextMenu.show(menu, { left: e.clientX, top: e.clientY });
  });

  const rangeSelector = new CellRangeSelector();

  grid.registerPlugin(rangeSelector);

  const updateViewportDebounced = _.debounce(() => {
    const vp = grid.getViewport();
    onViewportChanged?.(vp.top, vp.bottom);
  }, 100);

  grid.onViewportChanged.subscribe((e: any, args: any) => {
    updateViewportDebounced();
  });

  // MUC: one React root per histogram header cell, unmounted when the cell
  // is re-rendered or destroyed and when the grid is disposed (leaked
  // before). Unmounting is deferred: SlickGrid may call us during a React
  // commit, where a synchronous unmount warns.
  const histoRoots = new Map<HTMLElement, ReactDOM.Root>();
  const releaseRoot = (node: HTMLElement) => {
    const old = histoRoots.get(node);
    if (old) {
      histoRoots.delete(node);
      setTimeout(() => old.unmount(), 0);
    }
  };
  grid.onBeforeHeaderRowCellDestroy?.subscribe((e: any, { node }: any) => {
    releaseRoot(node);
  });

  grid.onHeaderRowCellRendered.subscribe((e: any, { node, column }: any) => {
    releaseRoot(node);
    const latestHistoMap = getProps().histoMap ?? histoMap;
    if (dataView && latestHistoMap && latestHistoMap[column.id]) {
      const histo = latestHistoMap[column.id];
      const dv = getProps().dataView ?? dataView;
      if (dv.schema.columnMetadata[column.id] == null) return;
      const colType = dv.schema.columnType(column.id);
      // a fresh child: the old root may still own `node` until it unmounts
      node.textContent = "";
      const host = document.createElement("div");
      host.className = "tad-histo-host";
      node.appendChild(host);
      const root = ReactDOM.createRoot(host);
      histoRoots.set(node, root);
      root.render(
        <NumericColumnHistogram
          histData={histo}
          colType={colType}
          onHistogramBrushRange={onHistogramBrushRange}
          onHistogramBrushFilter={onHistogramBrushFilter}
        />
      );
      node.classList.add("slick-editable");
    }
  });

  // Excel-style filter icon in every column header
  grid.onHeaderCellRendered.subscribe((e: any, { node, column }: any) => {
    const colId: string = column.id;
    const st = headerFilterApi.filterState(colId);
    if (st === "none") return;
    const btn = document.createElement("span");
    btn.setAttribute("role", "button");
    btn.className =
      "tad-hdr-filter " +
      Classes.ICON_STANDARD +
      " " +
      (st === "on"
        ? "bp4-icon-filter tad-hdr-filter-on"
        : st === "disabled"
        ? "bp4-icon-caret-down tad-hdr-filter-disabled"
        : "bp4-icon-caret-down");
    btn.title =
      st === "disabled"
        ? "Kolom pivot tidak bisa difilter di sini; filter kolom asalnya."
        : st === "on"
        ? "Kolom ini sedang difilter — klik untuk mengubah"
        : "Filter kolom ini";
    // keep the click away from SlickGrid: no sort, no column drag
    btn.addEventListener("mousedown", (ev) => ev.stopPropagation());
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      if (st !== "disabled") {
        headerFilterApi.open(colId, btn.getBoundingClientRect());
      }
    });
    node.appendChild(btn);
    node.classList.add("tad-hdr-has-filter");
    if (st === "on") node.classList.add("tad-hdr-filtered");
  });

  grid.onSort.subscribe((e: any, args: any) => {
    // console.log("grid onSort: ", args);
    // convert back from slickGrid format: */
    const sortKey = args.sortCols.map((sc: any) => [
      sc.sortCol.field,
      sc.sortAsc,
    ]);
    onSetSortKey?.(sortKey);
  });

  const handleGridClick = (e: any, args: any) => {
    // log.info("onGridClick: ", e, args);
    const columns = grid.getColumns();
    const col = columns[args?.cell];
    // log.info("onGridClick: column: ", col);
    var item = grid.getDataItem(args?.row);
    // MUC: clicks on an empty area / a row that is not loaded
    if (!col || !item) return;

    onGridClick?.(args.row, args.cell, item, col.id, item[col.id]);
  };

  grid.onClick.subscribe(handleGridClick);

  grid.onColumnsReordered.subscribe((e: any, args: any) => {
    const cols = grid.getColumns();
    const userCols = userColumnSet(getProps());
    const displayColIds = cols
      .map((c: any) => c.field)
      .filter((cid: any) => !isInternalGridColumn(String(cid), userCols));
    getProps().onSetColumnOrder?.(displayColIds);
  });

  // load the first page
  grid.onViewportChanged.notify();

  const dispose = () => {
    updateViewportDebounced.cancel();
    for (const node of Array.from(histoRoots.keys())) {
      releaseRoot(node);
    }
  };
  return { grid, dispose };
};

interface GridState {
  grid: any;
  colWidthsMap: ColWidthMap | null;
  slickColMap: any;
  containerId: string;
  /** data columns the widths were computed for (MUC) */
  widthsKey?: string;
  dispose?: () => void;
}

/** MUC: destroy a grid and everything attached to it */
const disposeGridState = (gs: GridState | null) => {
  if (!gs) return;
  try {
    gs.dispose?.();
    gs.grid?.destroy?.();
  } catch (e) {
    console.warn("disposeGridState: ", e);
  }
};

/*
 * MUC: column widths follow the data. When another file / table is shown
 * (different data columns) the old widths are dropped; columns without a
 * width get one as soon as rows are loaded.
 */
const refreshColWidths = (
  gs: GridState,
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  dataView: PagedDataView,
  userCols: ReadonlySet<string>
) => {
  const dataCols = dataView.schema.columns.filter(
    (c) => !isInternalGridColumn(c, userCols)
  );
  const key = dataCols.join("\u0000");
  if (gs.widthsKey !== key || gs.colWidthsMap == null) {
    gs.colWidthsMap = {};
    gs.widthsKey = key;
  }
  if (dataView.getItemCount() === 0) return;
  for (const cid of dataView.schema.columns) {
    if (gs.colWidthsMap[cid] == null) {
      gs.colWidthsMap[cid] = getColWidth(getColumnFormatter, dataView, cid);
    }
  }
};

const updateColWidth = (
  gs: GridState,
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  dataView: PagedDataView,
  colId: string
) => {
  const colWidth = getColWidth(getColumnFormatter, dataView, colId);
  gs.colWidthsMap![colId] = colWidth;
  gs.slickColMap[colId].width = colWidth;
};

// Get grid columns based on current column visibility settings:
const getGridCols = (
  gs: GridState,
  isPivoted: boolean,
  showHiddenColumns: boolean,
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter,
  dataView: PagedDataView,
  displayColumns: string[]
) => {
  // MUC: skip columns the current data does not have (yet)
  let gridCols = displayColumns
    .map((cid) => gs.slickColMap[cid])
    .filter((gc) => gc != null);
  if (isPivoted && gs.slickColMap["_pivot"] != null) {
    updateColWidth(gs, getColumnFormatter, dataView!, "_pivot");
    let pivotCol = gs.slickColMap["_pivot"];
    gridCols.unshift(pivotCol);
  }
  if (showHiddenColumns) {
    const hiddenColIds = _.difference(
      _.keys(gs.slickColMap),
      gridCols.map((gc) => gc.field)
    );
    const hiddenCols = hiddenColIds.map((cid) => gs.slickColMap[cid]);
    gridCols = gridCols.concat(hiddenCols);
  }
  return gridCols;
};

/*
 * update grid from dataView
 */
const updateGrid = (gs: GridState, props: DataGridProps) => {
  const {
    dataView,
    getColumnFormatter,
    getColumnCssClassName,
    isPivoted,
    showHiddenColumns,
    displayColumns,
    pivotColumnDisplayName,
    sortKey,
  } = props;

  refreshColWidths(gs, getColumnFormatter, dataView!, userColumnSet(props));
  gs.slickColMap = mkSlickColMap(
    dataView!.schema,
    getColumnFormatter,
    getColumnCssClassName,
    pivotColumnDisplayName ?? "",
    gs.colWidthsMap!
  );
  const gridCols = getGridCols(
    gs,
    isPivoted!,
    showHiddenColumns,
    getColumnFormatter,
    dataView!,
    displayColumns
  );

  const grid = gs.grid;

  const gridOptions = getGridOptions(props);
  // console.log("updateGrid: gridOptions: ", gridOptions);

  grid.setOptions(gridOptions);
  grid.setHeaderRowVisibility(gridOptions.showHeaderRow);

  // In pre-Hooks version, we wouldn't do this on first render (grid creation).
  // May want or need to optimize for that case.
  grid.setColumns(gridCols);
  grid.setData(dataView);

  // update sort columns:
  const vpSortKey = sortKey
    ? sortKey.map(([columnId, sortAsc]) => ({ columnId, sortAsc }))
    : [];
  grid.setSortColumns(vpSortKey);
  grid.invalidateAllRows();
  grid.updateRowCount();
  grid.render();
  grid.resizeCanvas();
};

const createGridState = (
  containerId: string,
  props: DataGridProps,
  copyApi: CopyApi,
  headerFilterApi: HeaderFilterApi,
  getProps: () => DataGridProps
): GridState => {
  const {
    dataView,
    showColumnHistograms,
    histoMap,
    getColumnFormatter,
    getColumnCssClassName,
    pivotColumnDisplayName,
    showLoadingModal,
    clipboard,
    openURL,
    embedded,
    isPivoted,
    showHiddenColumns,
    displayColumns,
  } = props;

  const gs: GridState = {
    grid: null,
    colWidthsMap: null,
    slickColMap: null,
    containerId,
  };
  refreshColWidths(gs, getColumnFormatter, dataView!, userColumnSet(props));
  gs.slickColMap = mkSlickColMap(
    dataView!.schema,
    getColumnFormatter,
    getColumnCssClassName,
    pivotColumnDisplayName ?? "",
    gs.colWidthsMap!
  );

  const gridCols = getGridCols(
    gs,
    isPivoted ?? false,
    showHiddenColumns,
    getColumnFormatter,
    dataView!,
    displayColumns
  );
  const { grid, dispose } = createGrid(
    containerId,
    gridCols,
    dataView,
    props,
    copyApi,
    headerFilterApi,
    getProps
  );
  gs.grid = grid;
  gs.dispose = dispose;
  return gs;
};

/** The query behind the grid, so quick copy can fetch every row again. */
export interface GridCopySource {
  dbc: reltab.DataSourceConnection;
  query: reltab.QueryExp;
  rowCount: number;
}

interface TooBigInfo {
  reason: CopyTooBigReason;
  rowCount: number;
  estimatedChars?: number;
}

const fmtId = (n: number) => n.toLocaleString("id-ID");
const MI = 1024 * 1024;

/** Columns of the grid that hold data (skip internal _id, _depth, ...). */
const copyColumnsOf = (
  gridCols: any[],
  props: DataGridProps
): CopyColumn[] => {
  const schema = props.dataView?.schema;
  const ret: CopyColumn[] = [];
  for (const gc of gridCols) {
    const id: string = gc.id;
    if (id === "_pivot" && !userColumnSet(props).has(id)) {
      ret.push({ id, displayName: props.pivotColumnDisplayName ?? "Pivot" });
    } else if (!isInternalGridColumn(id, userColumnSet(props))) {
      const hasCol = schema != null && schema.columnMetadata[id] != null;
      ret.push({
        id,
        displayName: hasCol ? schema!.displayName(id) : id,
        columnType: hasCol ? schema!.columnType(id) : null,
      });
    }
  }
  return ret;
};

export interface DataGridProps {
  dataView: PagedDataView | null | undefined;
  showColumnHistograms?: boolean;
  histoMap?: reltab.ColumnHistogramMap;
  getColumnFormatter: (schema: reltab.Schema, cid: string) => CellFormatter;
  getColumnCssClassName: (schema: reltab.Schema, cid: string) => string | null;
  pivotColumnDisplayName?: string;
  isPivoted?: boolean;
  showHiddenColumns: boolean;
  displayColumns: string[];
  showLoadingModal: boolean;
  clipboard: SimpleClipboard;
  onViewportChanged?: (top: number, bottom: number) => void;
  onHistogramBrushRange?: (
    colId: string,
    range: [number, number] | null
  ) => void;
  onHistogramBrushFilter?: (
    colId: string,
    range: [number, number] | null
  ) => void;
  sortKey?: [string, boolean][];
  onSetSortKey?: (sortKey: [string, boolean][]) => void;
  onGridClick?: (
    row: number,
    column: number,
    dataRow: DataRow,
    columnId: string,
    cellVal: any
  ) => void;
  onGridSelectionChange?: (
    anchor: Cell,
    focus: Cell,
    columns: string[],
    items: any[][]
  ) => void;
  onSetColumnOrder?: (displayColumns: string[]) => void;
  openURL: OpenURLFn;
  embedded: boolean;
  /** query behind the grid; enables quick copy of all rows */
  copySource?: GridCopySource | null;
  /** open the Export dialog (offered when a copy is too big) */
  onOpenExport?: () => void;
  /** columns that currently have a filter (shown with a filled icon) */
  filteredColumnIds?: Set<string>;
  /** show the header filter icon; called with the icon's screen rect */
  onHeaderFilterClick?: (columnId: string, rect: DOMRect) => void;
  /** columns of the data (base schema): never treated as internal, even
   * when their name starts with "_" */
  baseColumns?: string[];
}

export const DataGrid: React.FunctionComponent<DataGridProps> = (
  props: DataGridProps
) => {
  const {
    dataView,
    showColumnHistograms,
    histoMap,
    showLoadingModal,
    embedded,
    onOpenExport,
  } = props;
  const containerIdRef = useRef(genContainerId());
  const [gridState, setGridState] = useState<GridState | null>(null);

  const prevShowColumnHistograms = useRef(showColumnHistograms);

  // ---- quick copy state ----
  // SlickGrid handlers are registered once per grid, so they reach the
  // latest props through this ref.
  const propsRef = useRef(props);
  propsRef.current = props;
  const gridRef = useRef<any>(null);
  const toasterRef = useRef<Toaster | null>(null);
  const copyBusyRef = useRef(false);
  const cancelCopyRef = useRef(false);
  const lastCopyTimeRef = useRef(0);
  const [copyProgress, setCopyProgress] = useState<CopyProgress | null>(null);
  const [tooBig, setTooBig] = useState<TooBigInfo | null>(null);

  const showToast = (
    message: string,
    intent: "success" | "warning" | "danger" = "success"
  ) => {
    toasterRef.current?.show({
      message,
      intent,
      icon: intent === "success" ? "clipboard" : "warning-sign",
      timeout: 3000,
    });
  };

  const totalRowsOf = (grid: any): number =>
    propsRef.current.copySource?.rowCount ?? grid.getDataLength();

  /**
   * Copy rows/cells to the clipboard. `range` null means the whole table.
   */
  const runCopy = async (range: GridRange | null, withHeader: boolean) => {
    const grid = gridRef.current;
    if (!grid || copyBusyRef.current) return;
    // Ctrl+C can arrive twice (grid keydown and the document copy event)
    const now = Date.now();
    if (now - lastCopyTimeRef.current < 300) return;
    lastCopyTimeRef.current = now;

    const p = propsRef.current;
    const gridCols: any[] = grid.getColumns();
    const totalRows = totalRowsOf(grid);
    const r: GridRange = range ?? {
      fromRow: 0,
      toRow: totalRows - 1,
      fromCell: 0,
      toCell: gridCols.length - 1,
    };
    const columns = copyColumnsOf(
      gridCols.slice(r.fromCell, r.toCell + 1),
      p
    );
    const nRows = r.toRow - r.fromRow + 1;
    if (columns.length === 0) {
      showToast("Tidak ada kolom untuk disalin.", "warning");
      return;
    }
    if (nRows <= 0) {
      // MUC: an empty result still copies its header row (as Excel does)
      if (withHeader) {
        p.clipboard.writeText(headerRow(columns) + "\r\n");
        showToast(`0 baris × ${fmtId(columns.length)} kolom disalin (header saja)`);
      } else {
        showToast("Tidak ada baris untuk disalin.", "warning");
      }
      return;
    }

    if (nRows > EXCEL_MAX_DATA_ROWS) {
      setTooBig({ reason: "rows", rowCount: nRows });
      return;
    }

    const done = (text: string) => {
      if (text.length > CLIPBOARD_MAX_CHARS) {
        setTooBig({
          reason: "chars",
          rowCount: nRows,
          estimatedChars: text.length,
        });
        return;
      }
      p.clipboard.writeText(text);
      showToast(
        `${fmtId(nRows)} baris × ${fmtId(columns.length)} kolom disalin`
      );
    };

    // Fast path: every requested row is already loaded in the grid.
    const dv = grid.getData();
    const pageStart: number = dv.getOffset?.() ?? 0;
    const pageEnd: number = pageStart + (dv.getItemCount?.() ?? 0) - 1;
    if (r.fromRow >= pageStart && r.toRow <= pageEnd) {
      const lines: string[] = withHeader ? [headerRow(columns)] : [];
      for (let row = r.fromRow; row <= r.toRow; row++) {
        const item = dv.getItem(row);
        lines.push(
          tsvRow(
            columns.map((c) => rawCellText(item?.[c.id], c.columnType))
          )
        );
      }
      done(lines.join("\r\n") + (withHeader || nRows > 1 ? "\r\n" : ""));
      return;
    }

    const src = p.copySource;
    if (!src) {
      showToast("Data belum siap untuk disalin, coba lagi.", "warning");
      return;
    }

    copyBusyRef.current = true;
    cancelCopyRef.current = false;
    let progressShown = false;
    const showTimer = setTimeout(() => {
      progressShown = true;
      setCopyProgress({ rowsDone: 0, rowCount: nRows });
    }, 250);
    try {
      const res = await buildTsvFromQuery({
        dbc: src.dbc,
        query: src.query,
        columns,
        fromRow: r.fromRow,
        rowCount: nRows,
        withHeader,
        onProgress: (prog) => {
          if (progressShown) setCopyProgress(prog);
        },
        isCancelled: () => cancelCopyRef.current,
      });
      if (res.status === "ok") {
        done(res.text);
      } else if (res.status === "tooBig") {
        setTooBig({
          reason: res.reason,
          rowCount: nRows,
          estimatedChars: res.estimatedChars,
        });
      } else {
        showToast("Penyalinan dibatalkan.", "warning");
      }
    } catch (err) {
      console.error("quick copy failed: ", err);
      showToast("Gagal menyalin: " + (err as Error).message, "danger");
    } finally {
      clearTimeout(showTimer);
      setCopyProgress(null);
      copyBusyRef.current = false;
    }
  };

  const isWholeTable = (grid: any, range: GridRange): boolean =>
    range.fromRow === 0 &&
    range.toRow >= totalRowsOf(grid) - 1 &&
    range.fromCell === 0 &&
    range.toCell >= grid.getColumns().length - 1;

  const copyImpl: CopyApi = {
    copySelection: () => {
      const grid = gridRef.current;
      if (!grid) return;
      const ranges: GridRange[] = grid.getSelectionModel().getSelectedRanges();
      if (!ranges || ranges.length === 0) return;
      const range = ranges[0];
      if (isWholeTable(grid, range)) {
        // Ctrl+A then Ctrl+C: everything, with header
        runCopy(null, true);
      } else {
        runCopy(range, false);
      }
    },
    copyRange: (range, withHeader) => runCopy(range, withHeader),
    copyTable: () => runCopy(null, true),
    selectAll: () => {
      const grid = gridRef.current;
      if (!grid) return;
      const nRows = totalRowsOf(grid);
      const nCols = grid.getColumns().length;
      if (nRows === 0 || nCols === 0) return;
      grid
        .getSelectionModel()
        .setSelectedRanges([new Slick.Range(0, 0, nRows - 1, nCols - 1)]);
    },
  };
  const copyImplRef = useRef(copyImpl);
  copyImplRef.current = copyImpl;
  // stable facade handed to SlickGrid handlers
  const copyApiRef = useRef<CopyApi>({
    copySelection: () => copyImplRef.current.copySelection(),
    copyRange: (range, withHeader) =>
      copyImplRef.current.copyRange(range, withHeader),
    copyTable: () => copyImplRef.current.copyTable(),
    selectAll: () => copyImplRef.current.selectAll(),
  });

  const headerFilterApiRef = useRef<HeaderFilterApi>({
    filterState: (colId) => {
      const p = propsRef.current;
      if (!p.onHeaderFilterClick) return "none";
      const userCols = userColumnSet(p);
      if (colId === "_pivot" && !userCols.has(colId)) return "disabled";
      if (isInternalGridColumn(colId, userCols)) return "none";
      return p.filteredColumnIds?.has(colId) ? "on" : "off";
    },
    open: (colId, rect) => propsRef.current.onHeaderFilterClick?.(colId, rect),
  });

  React.useEffect(() => {
    const containerEl = () => document.getElementById(containerIdRef.current);

    // Electron's Edit > Copy (Ctrl+C) arrives as a document "copy" event.
    // Leave it alone when the user is copying text from an input field or a
    // text selection; otherwise copy the grid selection.
    const onCopy = (e: ClipboardEvent) => {
      if (propsRef.current.embedded) return;
      if (isEditableTarget(document.activeElement)) return;
      // MUC: copying inside a dialog / popup is not a grid copy
      if (overlayActive(e.target)) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().length > 0) return;
      // we write the clipboard ourselves; no default copy on top of it
      e.preventDefault();
      copyApiRef.current.copySelection();
    };

    // MUC: grid cell links have no inline onclick (CSP); cancel the default
    // navigation here. The grid click handler opens the URL through openURL.
    const onLinkClick = (e: MouseEvent) => {
      const t = e.target as Element | null;
      const a = t && typeof t.closest === "function" ? t.closest("a.tad-cell-link") : null;
      const el = containerEl();
      if (a && el && el.contains(a)) {
        e.preventDefault();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (isEditableTarget(e.target as Element)) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === "c") {
        if (!containerEl()) return;
        // MUC: not while a dialog (Export, ...) or a filter popup is open
        if (overlayActive(e.target)) return;
        // Listener runs in the capture phase: stop the event here so
        // SlickGrid's CellCopyManager (which ignores Shift) does not treat it
        // as a plain Ctrl+C and copy only the active cell first.
        e.preventDefault();
        e.stopPropagation();
        copyApiRef.current.copyTable();
      } else if (!e.shiftKey && key === "a") {
        const el = containerEl();
        if (el && el.contains(e.target as Node)) {
          e.preventDefault();
          copyApiRef.current.selectAll();
        }
      }
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("click", onLinkClick, true);
    document.addEventListener("auxclick", onLinkClick, true);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onLinkClick, true);
      document.removeEventListener("auxclick", onLinkClick, true);
    };
  }, []);

  // MUC: destroy the grid (and histogram roots, timers) on unmount
  const gridStateRef = useRef<GridState | null>(null);
  React.useEffect(
    () => () => {
      disposeGridState(gridStateRef.current);
      gridStateRef.current = null;
      gridRef.current = null;
    },
    []
  );

  React.useLayoutEffect(() => {
    let gs = gridState;
    // The extra check here for prevShowColumnHistograms is a workaround
    // for an apparent bug in SlickGrid where it doesn't seem to re-render
    // correctly when we dynamically change the showHeaderRow option on the grid.
    if (
      gs === null ||
      (prevShowColumnHistograms.current !== showColumnHistograms && histoMap)
    ) {
      // log.debug("RawGridPane: creating grid state");
      // MUC: the previous grid is destroyed first (it used to be left behind)
      disposeGridState(gs);
      gs = createGridState(
        containerIdRef.current,
        props,
        copyApiRef.current,
        headerFilterApiRef.current,
        () => propsRef.current
      );
      gridStateRef.current = gs;
      gridRef.current = gs.grid;
      gs.grid.resizeCanvas();
      setGridState(gs);
      // log.debug("RawGridPane: done creating grid state");
      prevShowColumnHistograms.current = showColumnHistograms;
    }
    if (dataView != null) {
      // log.debug("RawGridPane: updating grid");
      updateGrid(gs, props);
    } else {
      // log.debug("RawGridPane: no view change, skipping grid update");
    }
    // MUC: also re-render columns / header icons when only these change
  }, [
    dataView,
    gridState,
    showColumnHistograms,
    props.filteredColumnIds,
    props.displayColumns,
    props.sortKey,
    props.isPivoted,
    props.showHiddenColumns,
    histoMap,
    props.pivotColumnDisplayName,
  ]);

  const handleGridResize = () => {
    // TODO: debounce?
    if (gridState) {
      gridState.grid.resizeCanvas();
    }
  };

  const lm = showLoadingModal ? <LoadingModal embedded={embedded} /> : null;

  const progressDialog = (
    <Dialog
      title="Menyalin ke clipboard"
      isOpen={copyProgress != null}
      isCloseButtonShown={false}
      canOutsideClickClose={false}
      onClose={() => {
        cancelCopyRef.current = true;
      }}
    >
      <div className={Classes.DIALOG_BODY}>
        <p>
          {copyProgress
            ? `${fmtId(copyProgress.rowsDone)} dari ${fmtId(
                copyProgress.rowCount
              )} baris`
            : ""}
        </p>
        <ProgressBar
          value={
            copyProgress && copyProgress.rowCount > 0
              ? copyProgress.rowsDone / copyProgress.rowCount
              : undefined
          }
        />
      </div>
      <div className={Classes.DIALOG_FOOTER}>
        <div className={Classes.DIALOG_FOOTER_ACTIONS}>
          <Button onClick={() => (cancelCopyRef.current = true)}>Batal</Button>
        </div>
      </div>
    </Dialog>
  );

  let tooBigDetail = "";
  if (tooBig) {
    tooBigDetail =
      tooBig.reason === "rows"
        ? `Hasil berisi ${fmtId(tooBig.rowCount)} baris, sedangkan Excel ` +
          `hanya menampung ${fmtId(EXCEL_MAX_DATA_ROWS)} baris data.`
        : // MUC: both numbers in the same unit (Mi = 1024 x 1024 characters)
          `Perkiraan ukuran ${((tooBig.estimatedChars ?? 0) / MI).toLocaleString(
            "id-ID",
            { maximumFractionDigits: 1 }
          )} Mi karakter, melebihi batas clipboard ` +
          `${fmtId(CLIPBOARD_MAX_CHARS / MI)} Mi karakter ` +
          `(1 Mi = 1.048.576).`;
  }
  const tooBigDialog = (
    <Dialog
      title="Terlalu besar untuk clipboard"
      icon="warning-sign"
      isOpen={tooBig != null}
      onClose={() => setTooBig(null)}
    >
      <div className={Classes.DIALOG_BODY}>
        <p className="bp4-text-large">
          Terlalu besar untuk clipboard — gunakan Export Filtered CSV.
        </p>
        <p>{tooBigDetail}</p>
      </div>
      <div className={Classes.DIALOG_FOOTER}>
        <div className={Classes.DIALOG_FOOTER_ACTIONS}>
          <Button onClick={() => setTooBig(null)}>Tutup</Button>
          {onOpenExport ? (
            <Button
              intent="primary"
              icon="export"
              onClick={() => {
                setTooBig(null);
                onOpenExport();
              }}
            >
              Buka Export...
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );

  return (
    <div className="gridPaneOuter">
      <div className="gridPaneInner tad-grid-with-corner">
        <div className="tad-grid-corner">
          <Button
            className="tad-grid-corner-copy"
            small
            minimal
            icon="th"
            title="Copy tabel + header (Ctrl+Shift+C)"
            aria-label="Copy tabel + header"
            onClick={() => copyApiRef.current.copyTable()}
          />
        </div>
        <ResizeSensor onResize={handleGridResize}>
          <div
            id={containerIdRef.current}
            className="slickgrid-container full-height tad-grid-body"
          />
        </ResizeSensor>
      </div>
      {lm}
      {progressDialog}
      {tooBigDialog}
      <Toaster ref={toasterRef} position="bottom" />
    </div>
  );
};
