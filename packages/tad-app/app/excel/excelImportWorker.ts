/**
 * Import Data from Excel: worker thread entry (bundled to
 * dist/excelWorker.bundle.js). All parsing of untrusted .xlsx files happens
 * here, never in the main process. One job at a time per worker; the
 * orchestrator sends at most one.
 *
 * messages in:  { type: "scan", id, path, fileName, maxRows?, sheetNames? }
 *               { type: "import", id, path, fileLabel, plans, opts }
 *               { type: "cancel" }
 * messages out: { type: "result", id, result }
 *               { type: "error", id, message, cancelled }
 *               { type: "progress", id, sheetName, rows }
 *               { type: "sheetDone", id, result }
 */
import { parentPort } from "worker_threads";
import {
  CancelledError,
  importWorkbookSheets,
  scanWorkbook,
} from "./xlsxStreamReader";

const port = parentPort!;
let cancelled = false;
const isCancelled = () => cancelled;

const fail = (id: number, e: any) => {
  port.postMessage({
    type: "error",
    id,
    message: String(e?.message ?? e),
    cancelled: e instanceof CancelledError || cancelled,
  });
};

port.on("message", async (msg: any) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  const id = msg.id;
  cancelled = false;
  if (msg.type === "scan") {
    try {
      const result = await scanWorkbook(msg.path, msg.fileName, {
        maxRows: msg.maxRows,
        sheetNames: msg.sheetNames,
        isCancelled,
      });
      port.postMessage({ type: "result", id, result });
    } catch (e) {
      fail(id, e);
    }
  } else if (msg.type === "import") {
    try {
      const result = await importWorkbookSheets(
        msg.path,
        msg.fileLabel,
        msg.plans,
        msg.opts,
        {
          isCancelled,
          onProgress: (sheetName, rows) =>
            port.postMessage({ type: "progress", id, sheetName, rows }),
          onSheetDone: (res) => port.postMessage({ type: "sheetDone", id, result: res }),
        }
      );
      port.postMessage({ type: "result", id, result });
    } catch (e) {
      fail(id, e);
    }
  }
});
