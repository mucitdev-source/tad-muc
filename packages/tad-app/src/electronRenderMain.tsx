/*
 * main module for render process
 */
// MUC hardening: source-map-support (Node-only) removed; the renderer is
// sandboxed. DevTools uses the bundled source maps directly.
import * as React from "react";
import * as ReactDOM from "react-dom/client";
import OneRef, { mkRef, refContainer, mutableGet, StateRef } from "oneref";
import {
  AppPane,
  AppPaneBaseProps,
  ExportFormat,
  ParquetExportOptions,
} from "tadviewer";
import { PivotRequester } from "tadviewer";
import { AppState } from "tadviewer";
import { ViewParams, actions } from "tadviewer";
import { initAppState } from "tadviewer";
import * as reltab from "reltab";
import log from "loglevel";
import { ElectronTransportClient } from "./electronClient";
import { tadApi } from "./tadApi";
import { DataSourcePath, DataSourceId, RemoteReltabConnection } from "reltab";
import { OpenParams } from "./openParams";
import "./app.css";

const initMainProcess = () => tadApi.invoke("initMain");
const remoteErrorDialog = (title: string, msg: string, fatal = false) => {
  return tadApi.invoke("errorDialog", title, msg, fatal);
};
const newWindowFromDSPath = (
  dsPath: DataSourcePath,
  stateRef: StateRef<AppState>
) => tadApi.invoke("newWindowFromDSPath", dsPath);

type InitInfo = {
  connKey: DataSourceId;
};

let delay = (ms: number) => {
  if (ms > 0) {
    log.log("injecting delay of ", ms, " ms");
  }

  return new Promise((resolve) => setTimeout(resolve, ms));
};

function openParamsDSPath(
  openParams: OpenParams
): [DataSourcePath | null, ViewParams | null] {
  let targetDSPath: DataSourcePath | null;
  let viewParams: ViewParams | null = null;
  switch (openParams.openType) {
    case "fspath":
      const connKey: DataSourceId = {
        providerName: "localfs",
        resourceId: openParams.path,
      };
      targetDSPath = { sourceId: connKey, path: ["."] };
      break;
    case "dspath":
      targetDSPath = openParams.dsPath;
      break;
    case "tad":
      const parsedFileState = JSON.parse(openParams.fileContents!);
      const savedFileState = parsedFileState.contents;
      // attempt to migrate from version 1 format:
      if (parsedFileState.tadFileFormatVersion === 1) {
        const rawTargetPath = savedFileState.targetPath;
        log.info("Found older tad file format, targetPath: ", rawTargetPath);
        const connKey: DataSourceId = {
          providerName: "localfs",
          resourceId: rawTargetPath,
        };
        targetDSPath = { sourceId: connKey, path: ["."] };
      } else {
        targetDSPath = savedFileState.dsPath;
      }
      viewParams = ViewParams.deserialize(savedFileState.viewParams);
      break;
    case "empty":
      targetDSPath = null;
  }
  return [targetDSPath, viewParams];
}

async function openFromOpenParams(
  openParams: OpenParams | undefined,
  stateRef: StateRef<AppState>
) {
  let targetDSPath: DataSourcePath | null = null;
  let viewParams: ViewParams | null = null;

  if (openParams) {
    [targetDSPath, viewParams] = openParamsDSPath(openParams);
    if (targetDSPath !== null) {
      await actions.openDataSourcePath(
        targetDSPath,
        stateRef,
        viewParams ?? undefined
      );
    }
  }
}
// TODO: figure out how to initialize based on saved views or different file / table names
const init = async () => {
  const tStart = performance.now();
  log.setLevel(log.levels.INFO); // debug for more verbosity
  const appState = new AppState();
  const stateRef = mkRef(appState);
  const [App, listenerId] = refContainer<AppState, AppPaneBaseProps>(
    stateRef,
    AppPane
  );

  try {
    await initMainProcess();
    const tconn = new ElectronTransportClient();

    const rtc = new RemoteReltabConnection(tconn);

    var pivotRequester: PivotRequester | undefined | null = null;

    await initAppState(rtc, stateRef);

    // MUC hardening: only hand http(s) URLs to the OS; never file://,
    // smb://, or other schemes that can launch local programs.
    const openURL = (url: string) => {
      let protocol: string;
      try {
        protocol = new URL(url).protocol;
      } catch {
        log.warn("openURL: ignoring malformed URL");
        return;
      }
      if (protocol !== "http:" && protocol !== "https:") {
        log.warn("openURL: blocked URL with disallowed scheme: ", protocol);
        return;
      }
      // the main process validates the URL again before opening it
      tadApi.openExternal(url);
    };

    // MUC hardening: clipboard writes go through the main process
    const clipboard = {
      writeText: (text: string) => tadApi.writeClipboardText(text),
    };

    const root = ReactDOM.createRoot(document.getElementById("app")!);

    root.render(
      <App
        newWindow={newWindowFromDSPath}
        clipboard={clipboard}
        openURL={openURL}
        embedded={false}
        onBrowseExportPath={(exportFormat: ExportFormat) =>
          tadApi.send("browse-export-path", { exportFormat })
        }
        onExportFile={(
          exportFormat: ExportFormat,
          exportPath: string,
          parquetExportOptions: ParquetExportOptions
        ) =>
          tadApi.send("export-file", {
            exportFormat,
            exportPath,
            parquetExportOptions,
          })
        }
      />
    );
    const tRender = performance.now();
    log.debug("Time to initial render: ", (tRender - tStart) / 1000, " sec");
    // MUC: query errors are shown to the user (non-fatal) instead of only
    // being logged; the same message is not repeated within a few seconds.
    let lastQueryError = { msg: "", at: 0 };
    const showQueryError = (err: Error) => {
      const msg = err?.message ?? String(err);
      const now = Date.now();
      if (msg === lastQueryError.msg && now - lastQueryError.at < 5000) {
        return;
      }
      lastQueryError = { msg, at: now };
      remoteErrorDialog("Query Error", msg, false);
    };
    pivotRequester = new PivotRequester(stateRef, showQueryError);

    // MUC: open parameters come from the main process over IPC (see
    // appWindow.ts "getOpenParams"), not from the command line.
    const openParams = ((await tadApi.invoke("getOpenParams")) ?? undefined) as
      | OpenParams
      | undefined;
    try {
      await openFromOpenParams(openParams, stateRef);
    } catch (e) {
      const err = e as any;
      remoteErrorDialog("Error Opening File", err?.message ?? String(err), false);
    }

    tadApi.on("request-serialize-app-state", (req) => {
      const { requestId } = req;
      const curState = mutableGet(stateRef);
      const viewState = curState.viewState;
      if (viewState == null) {
        // empty window: nothing to save
        tadApi.send("response-serialize-app-state", {
          requestId,
          contents: null,
        });
        return;
      }
      const { dsPath } = viewState;
      const {
        searchExp: _searchExp,
        searchText: _searchText,
        ...viewParamsJS
      } = (viewState.viewParams as any).toJS(); // weird typing issue with immmutable
      // MUC: the Ctrl+F search is not part of the saved file
      const serState = {
        dsPath,
        viewParams: viewParamsJS,
      };
      tadApi.send("response-serialize-app-state", {
        requestId,
        contents: serState,
      });
    });
    tadApi.on("set-show-hidden-cols", (val) => {
      actions.setShowHiddenCols(val, stateRef);
    });
    tadApi.on("request-serialize-filter-query", (req) => {
      // console.log("got request-serialize-filter-query: ", req);
      const { requestId } = req;
      const curState = mutableGet(stateRef);
      const viewState = curState.viewState;
      if (viewState == null || viewState.queryView == null) {
        // empty window (or still loading): nothing to export
        tadApi.send("response-serialize-filter-query", {
          requestId,
          contents: null,
        });
        return;
      }
      const baseQuery = viewState.baseQuery;
      const viewParams = viewState.viewParams;
      const filterRowCount = viewState.queryView.filterRowCount;
      const queryObj = {
        // MUC: the rows on screen, Ctrl+F search included
        query: baseQuery.filter(viewParams.effectiveFilterExp()),
        filterRowCount,
        // MUC: export runs on this window's own data source
        sourceId: viewState.dbc.sourceId,
      };
      const contents = JSON.stringify(queryObj);
      tadApi.send("response-serialize-filter-query", {
        requestId,
        contents,
      });
    });
    tadApi.on("open-export-begin-dialog", (req) => {
      const { openState, saveFilename } = req;
      actions.setExportBeginDialogOpen(openState, stateRef);
    });
    tadApi.on("open-export-progress-dialog", (req) => {
      const { openState, exportPathBaseName } = req;
      actions.setExportProgressDialogOpen(
        openState,
        exportPathBaseName,
        stateRef
      );
    });
    tadApi.on("close-export-progress-dialog", (req) => {
      actions.setExportProgressDialogOpen(false, "", stateRef);
    });
    tadApi.on("set-export-path", (req) => {
      const { exportPath } = req;
      actions.setExportPath(exportPath, stateRef);
    });
    tadApi.on("export-progress", (req) => {
      const { percentComplete } = req;
      actions.setExportProgress(percentComplete, stateRef);
    });
    tadApi.on("open-file", (req) => {
      const { openParams } = req;
      openFromOpenParams(openParams, stateRef).catch((err) =>
        remoteErrorDialog(
          "Error Opening File",
          err?.message ?? String(err),
          false
        )
      );
    });

    document.addEventListener("copy", function (e) {});

    tadApi.send("render-init-complete");
  } catch (e) {
    const err = e as any;
    console.error(
      "renderMain: caught error during initialization: ",
      err.message,
      err.stack
    );
    remoteErrorDialog("Error initializing Tad", err.message, true);
  }
};
init();
