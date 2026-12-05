/*
 * Render entry for the "Import Data from Excel" wizard window
 * (html/excel-import.html). Sandboxed page: no Node.js, only
 * window.tadExcelImport from app/excelImportPreload.js.
 */
import * as React from "react";
import * as ReactDOM from "react-dom/client";
import "@blueprintjs/core/lib/css/blueprint.css";
import "./excelImport/excelImport.css";
import { ExcelImportApp } from "./excelImport/ExcelImportApp";

const root = ReactDOM.createRoot(document.getElementById("excel-import-root")!);
root.render(<ExcelImportApp />);
