import "source-map-support/register";
import commandLineArgs, {
  CommandLineOptions,
  ParseOptions,
} from "command-line-args";
import getUsage from "command-line-usage";
import log from "electron-log";
import * as logLevel from "loglevel";
import * as reltab from "reltab";
// MUC hardening: the BigQuery provider is not bundled. Only local data
// sources (DuckDB files and the local filesystem) are available.
import * as reltabDuckDB from "reltab-duckdb";
import "reltab-duckdb";
import * as reltabFS from "reltab-fs";
import "reltab-fs";
import * as setup from "./setup";
import * as quickStart from "./quickStart";
import * as appMenu from "./appMenu";
import * as appWindow from "./appWindow";
import { registerExcelImportHandlers } from "./excelImportWindow";
import { assertTrustedSender, registerSecureIpcHandlers } from "./ipcSecurity";
import electron, { BrowserWindow, contextBridge, ipcMain } from "electron";
import fs from "fs";

const dialog = electron.dialog;
const app = electron.app;

import path from "path";

import pkgInfo from "../package.json";
import {
  DataSourceId,
  EvalQueryOptions,
  TransportServer,
  serverInit,
  DataSourcePath,
  DbDataSource,
} from "reltab";
import { isIPFSPath } from "reltab-fs";

require("console.table"); // Can insert delay in promise chain by:
// delay(amount).then(() => ...)

let delay = (ms: number) => {
  if (ms > 0) {
    log.log("injecting delay of ", ms, " ms");
  }

  return new Promise((resolve) => setTimeout(resolve, ms));
};

class ElectronTransportServer implements TransportServer {
  registerInvokeHandler(
    functionName: string,
    handler: (req: any) => Promise<any>
  ): void {
    // TODO: catch exceptions and map into a serializable failure
    // MUC hardening: only Tad's own pages may call the data source API
    ipcMain.handle(functionName, async (event, req) => {
      assertTrustedSender(event, functionName);
      return handler(req);
    });
  }
}

/*
 * main process initialization
 *
 * invoked via electron remote
 *
 */

let mainInitialized = false;

const initMainAsync = async (options: any): Promise<void> => {
  if (mainInitialized) {
    return;
  }
  let rtOptions: any = {};

  if (options["show-queries"]) {
    rtOptions.showQueries = true;
    logLevel.setLevel(logLevel.levels.INFO);
    log.info("initMainAsync -- showQueries enabled, set log level to INFO");
  }
  log.debug("initMainAsync: ", options);

  /*
  let rtc: reltabSqlite.SqliteContext;
  let connKey: DataSourceId;

  connKey = {
    providerName: "sqlite",
    resourceId: ":memory:",
  };
  rtc = (await getConnection(connKey)) as reltabSqlite.SqliteContext;
  */
  let connKey: DataSourceId;

  /*
  connKey = {
    providerName: "duckdb",
    resourceId: ":memory:",
  };
  */

  /*
  connKey = {
    providerName: "localfs",
    resourceId: "",
  };
  const rtc = await getConnection(connKey);

  (global as any).appRtc = rtc;
  */
  const ts = new ElectronTransportServer();
  serverInit(ts);

  mainInitialized = true;
};

const newWindowFromDSPath = async (path: DataSourcePath) => {
  await appWindow.createFromDSPath(path);
};

const remotableNewWindowFromDSPath = (
  dsPathStr: string,
  cb: (res: any, err: any) => void
) => {
  const dsPath: DataSourcePath = JSON.parse(dsPathStr) as DataSourcePath;
  newWindowFromDSPath(dsPath)
    .then(() => cb(null, null))
    .catch((err) => cb(err, null));
};

const appInit = (options: any) => {
  // log.log('appInit: ', options)
  ipcMain.handle("initMain", async (event) => {
    assertTrustedSender(event, "initMain");
    return initMainAsync(options);
  });
  ipcMain.handle("errorDialog", (event, title, msg, fatal) => {
    assertTrustedSender(event, "errorDialog");
    return errorDialog(String(title), String(msg), fatal === true);
  });
  ipcMain.handle("newWindowFromDSPath", (event, dsPath) => {
    assertTrustedSender(event, "newWindowFromDSPath");
    return newWindowFromDSPath(dsPath);
  });
  registerSecureIpcHandlers();
  // MUC: Excel import wizard channels (they only answer the wizard window)
  registerExcelImportHandlers();
  appMenu.createMenu(); // log.log('appInit: done')
};

const optionDefinitions = [
  {
    name: "srcfile",
    type: String,
    multiple: true,
    defaultOption: true,
    typeLabel:
      "{underline file}.csv or {underline file}.tad or sqlite://{underline file}/{underline table}",
    description:
      "CSV file(.csv with header row), Tad(.tad) file, Parquet file or sqlite file to view",
  },
  {
    name: "executed-from",
    type: String,
    description: "pathname to working directory",
  },
  {
    name: "foreground",
    alias: "f",
    type: Boolean,
    description: "keep in foreground",
  },
  {
    name: "help",
    alias: "h",
    type: Boolean,
    description: "Show usage information",
  },
  {
    name: "hidden-cols",
    type: Boolean,
    description: "Show hidden columns (for debugging)",
  },
  {
    name: "show-queries",
    type: Boolean,
    description: "Show generated SQL queries on console when in foreground",
  },
  {
    name: "version",
    alias: "v",
    type: Boolean,
    description: "Print version number and exit",
  },
];
const usageInfo = [
  {
    header: "Tad",
    content: "A viewer for tabular data.",
  },
  {
    header: "Synopsis",
    content: [
      "$ tad [{italic options}] {underline file}.csv",
      "$ tad [{italic options}] {underline file}.csv.gz",
      "$ tad [{italic options}] {underline file}.duckdb",
      "$ tad [{italic options}] {underline file}.parquet",
      "$ tad [{italic options}] {underline file}.tad",
      "$ tad [{italic options}] {underline file}.tsv",
      "$ tad [{italic options}] {underline directory}",
    ],
  },
  {
    header: "Options",
    optionList: optionDefinitions.filter((opt) => opt.name !== "srcfile"),
  },
];

const showVersion = () => {
  const version = pkgInfo.version;
  console.log(version);
};

const showUsage = () => {
  const usage = getUsage(usageInfo);
  console.log(usage);
};

const reportFatalError = (msg: string) => {
  dialog.showErrorBox("Error starting Tad", msg);
  app.quit();
};

const errorDialog = async (
  title: string,
  msg: string,
  fatal = false
): Promise<void> => {
  log.log("*** errorDialog: ", title, msg, fatal);
  dialog.showErrorBox(title, msg);

  if (fatal) {
    app.quit();
  }
};

// construct targetPath based on options:
const getTargetPath = (options: any, filePath: string): string => {
  let targetPath = undefined;
  let srcDir = options["executed-from"];

  // TODO: should probably export and use isIPFSPath from
  // reltab-fs
  // MUC: path.isAbsolute also knows C:\... and \\server\share\... paths
  if (
    srcDir &&
    filePath &&
    !path.isAbsolute(filePath) &&
    !isIPFSPath(filePath)
  ) {
    if (srcDir === ".") {
      srcDir = process.cwd();
    }
    // relative path -- prepend executed-from
    targetPath = path.join(srcDir, filePath);
    log.debug("relative path: ", srcDir, filePath, "--->", targetPath);
  } else {
    // absolute pathname or no srcDir:
    targetPath = filePath;
  }
  return targetPath;
};

async function openSrcFiles(options: commandLineArgs.CommandLineOptions) {
  // TODO: we may need to re-think this for e.g., url open events
  let win: BrowserWindow | null = null;
  for (const srcfile of options.srcfile) {
    const targetPath = getTargetPath(options, srcfile);
    if (win == null) {
      // MUC: a missing / unreadable file gets a clear message instead of an
      // unhandled rejection and a silent empty start
      try {
        win = await appWindow.createFromFile(targetPath);
      } catch (e) {
        const err = e as any;
        log.error("openSrcFiles: ", err);
        await errorDialog(
          "Error opening file",
          `Could not open "${targetPath}":\n${err?.message ?? String(err)}`
        );
      }
    } else {
      appWindow.runPostInit(win, () => {
        const openParams = appWindow.fileOpenParams(targetPath);
        win!.webContents.send("open-file", {
          openParams,
        });
      });
    }
  }
  return win;
}

let openFilePath: string | null = null;

// callback for app.makeSingleInstance:
const initApp =
  (firstInstance: any) =>
  async (instanceArgv: string[], workingDirectory: string | null) => {
    try {
      let argv = instanceArgv.slice(1);
      let awaitingOpenEvent = false;
      // macOS OpenWith peculiarity
      // Using context menu on Windows results in invoking .exe with
      // just the filename as argument, no directory passed in and
      // no shell wrapper, hence the check for argv.length > 1 here.
      // deal with weird difference between starting from npm and starting
      // from packaged shell wrapper:
      // Update (5/28/17): See also:
      // https://github.com/electron/electron/issues/4690
      //
      // argv && (argv.length > 1) && !(argv[0].startsWith('--executed-from'))

      if (process.defaultApp && argv.length > 0) {
        // npm / electron start -- passes '.' as first argument
        log.debug("*** defaultApp: injecting --executed-from");
        // Find the index of the last non-option argument:
        let lastNonOptionIndex = argv.length - 1;
        while (
          !argv[lastNonOptionIndex].startsWith("-") &&
          lastNonOptionIndex > 0
        ) {
          lastNonOptionIndex--;
        }
        if (argv[lastNonOptionIndex].startsWith("-")) {
          lastNonOptionIndex++;
        }
        argv.splice(lastNonOptionIndex, 0, "--executed-from");
        log.debug("*** after argument processing: ", argv);
      } // macOS insanity:  If we're started via Open With..., we get invoked
      // with -psn_0_XXXXX argument; let's just kill it:

      if (
        process.platform === "darwin" &&
        argv &&
        argv.length > 0 &&
        argv[0].startsWith("-psn_")
      ) {
        argv = argv.slice(1);
        awaitingOpenEvent = true;
      }

      let options: CommandLineOptions;
      const argOptions: ParseOptions = { argv };
      if (!firstInstance) {
        argOptions.partial = true;
      }
      try {
        options = commandLineArgs(optionDefinitions, argOptions);
      } catch (e) {
        const argErr = e as any;
        console.error("Error parsing command line arguments: ", argErr.message);
        options = { help: true };
      }
      // MUC: relative paths from a second instance are relative to that
      // instance's working directory, not to this process's
      if (!options["executed-from"] && workingDirectory) {
        options["executed-from"] = workingDirectory;
      }
      let quickExit = false;

      if (options.help) {
        showUsage();
        quickExit = true;
      }

      if (options.version) {
        showVersion();
        quickExit = true;
      }

      if (quickExit) {
        app.quit();
      } else {
        log.debug("*** options.srcfile: ", options.srcfile);
        const noSrcFile =
          options.srcfile == null || options.srcfile.length == 0;
        // Set in "ready" event handler:
        let isReady = false;

        if (firstInstance) {
          const handleOpen = async (
            event: electron.Event,
            filePath: string
          ) => {
            log.log("handleOpen called!");
            log.warn("got open-file event for: ", filePath);
            log.warn("handOpen: options: ", options);
            event.preventDefault();
            const targetPath = getTargetPath(options, filePath);

            if (isReady) {
              log.warn("open-file: app is ready, opening in new window");
              await appWindow.createFromFile(targetPath);
            } else {
              openFilePath = targetPath ?? null;
              log.warn("open-file: set openFilePath " + targetPath);
            }
          };

          app.on("open-file", handleOpen);
          app.on("open-url", (event, url) => {
            log.warn("got open-url: ", event, url);
            handleOpen(event, url);
          });
          const firstRun = setup.postInstallCheck();
          const showQuickStart = firstRun && setup.runningPackaged();

          process.on("uncaughtException", function (error) {
            log.error(error.message);
            log.error(error.stack);
            reportFatalError(error.message);
          }); // Quit when all windows are closed.

          app.on("window-all-closed", function () {
            // On OS X it is common for applications and their menu bar
            // to stay active until the user quits explicitly with Cmd + Q
            if (process.platform !== "darwin") {
              app.quit();
            }
          });
          app.on("activate", function () {
            // On OS X it's common to re-create a window in the app when the
            // dock icon is clicked and there are no other windows open.
          });

          // This method will be called when Electron has finished
          // initialization and is ready to create browser windows.
          // Some APIs can only be used after this event occurs.
          app.on("ready", async () => {
            // const startMsg = `pid ${process.pid}: Tad started, version: ${app.getVersion()}`
            // log.log(startMsg)
            // dialog.showMessageBox({ message: startMsg })
            appInit(options);

            let srcWin: BrowserWindow | null = null;
            if (!noSrcFile) {
              srcWin = await openSrcFiles(options).catch((err) => {
                errorDialog("Error opening file", err?.message ?? String(err));
                return null;
              });
            }

            if (showQuickStart) {
              quickStart.showQuickStart();
            }

            if (openFilePath) {
              const openMsg = `pid ${process.pid}: Got open-file for ${openFilePath}`;
              log.warn(openMsg);
              appWindow
                .createFromFile(openFilePath)
                .catch((err) =>
                  errorDialog("Error opening file", err?.message ?? String(err))
                );
            } else {
              // MUC: also when no command-line file could be opened, so the
              // app never keeps running without a window
              if ((noSrcFile || srcWin == null) && !awaitingOpenEvent) {
                app.focus();
                const win = await appWindow.newWindow();
                appWindow.openDialog("openFile", win);
              }
            }

            isReady = true;
          });
        } else {
          log.debug(
            "*** initApp: handling second-instance event: options: ",
            options
          );
          if (!noSrcFile) {
            await openSrcFiles(options).catch((err) =>
              errorDialog("Error opening file", err?.message ?? String(err))
            );
          } else {
            log.warn("initApp called with no targetPath");
            app.focus();
          }
        }
      }
    } catch (e) {
      const err = e as any;
      reportFatalError(err.message);
      log.error("Error: ", err.message);
      log.error(err.stack);
      showUsage();
      app.quit();
    }
  };

/*
 * MUC hardening: lock down every web contents the app creates.
 * Tad's windows only ever load local files from the app bundle, so:
 *  - renderer-initiated navigation (e.g. clicking an <a> in a grid cell) is blocked
 *  - window.open / target=_blank popups are denied
 *  - <webview> tags are refused
 *  - permission requests (camera, mic, geolocation, notifications, ...) are denied
 */
const hardenWebContents = () => {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-navigate", (navEvent, navUrl) => {
      log.warn("blocked renderer navigation to: ", navUrl);
      navEvent.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      log.warn("blocked window.open for: ", url);
      return { action: "deny" };
    });
    contents.on("will-attach-webview", (wvEvent) => {
      wvEvent.preventDefault();
    });
  });
  app.on("ready", () => {
    const ses = electron.session.defaultSession;
    ses.setPermissionRequestHandler((_wc, _permission, callback) =>
      callback(false)
    );
    // Tad makes no network requests of its own; also make sure Chromium's
    // spell checker never downloads dictionaries (redirector.gvt1.com).
    ses.setSpellCheckerEnabled(false);
    if (process.platform === "linux") {
      // Linux uses Hunspell and would fetch a dictionary for the UI language
      // (Windows/macOS use the OS spell checker and download nothing).
      ses.setSpellCheckerLanguages([]);
    }
  });
};

const main = () => {
  hardenWebContents();

  // turn off console logging on win32:
  if (process.platform === "win32") {
    log.transports.file.level = false;
  }

  const firstInstance = app.requestSingleInstanceLock();
  if (!firstInstance) {
    app.quit();
  } else {
    // first instance:
    log.warn("firstInstance. argv: ", process.argv);

    app.on(
      "second-instance",
      (event, commandLine, workingDirectory, additionalData) => {
        console.log(
          "*** got secondInstance event: ",
          commandLine,
          workingDirectory,
          event,
          additionalData
        );
        initApp(false)(commandLine, workingDirectory);
      }
    );

    app.setName("Tad");
    initApp(firstInstance)(process.argv, null);
  }
};

main();
