/**
 * MUC: minimal streaming .xlsx writer for Export (docs/PRD-produktivitas-konsultan.md F1).
 *
 * Rows go straight into the ZIP (yazl) one sheet at a time, so memory stays
 * small however many rows are exported. Rules that keep the file safe:
 *  - no formula is ever written (no <f>): text such as "=CMD|..." stays text;
 *  - every string is XML-escaped and characters XML 1.0 forbids are removed;
 *  - integers with more than 15 digits (NPWP, NIK) are text, since Excel
 *    rounds numbers after 15 digits;
 *  - the file is written to a temporary name and renamed when complete.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { PassThrough } from "stream";
import { once } from "events";
import { ZipFile } from "yazl";

/** Excel's limit is 1,048,576 rows; one is the header */
export const MAX_DATA_ROWS_PER_SHEET = 1048575;
export const MAX_CELL_CHARS = 32767;
const MAX_COL_WIDTH = 60;
const MAX_SAFE_DIGITS = 15;

export interface XlsxColumn {
  header: string;
  /** reltab ColumnKind */
  kind: string;
  /** SQL type name (DATE vs TIMESTAMP, TIME) */
  sqlTypeName: string;
}

export interface XlsxResult {
  rows: number;
  sheets: number;
  truncatedCells: number;
}

// cellXfs indexes in styles.xml
const S_HEADER = 1;
const S_DATE = 2;
const S_DATETIME = 3;
const S_TIME = 4;

const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export const xmlText = (s: string): string =>
  s
    .replace(INVALID_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const columnLetter = (idx: number): string => {
  let n = idx + 1;
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const sheetName = (i: number) => (i === 0 ? "Data" : `Data (${i + 1})`);

/** days since 1899-12-30 (Excel's serial date), from a UTC Date */
const excelSerial = (d: Date): number => d.getTime() / 86400000 + 25569;

const jsonText = (v: any): string =>
  JSON.stringify(v, (_k, x) =>
    typeof x === "bigint"
      ? x.toString()
      : x instanceof Uint8Array
      ? Array.from(x)
      : x
  );

type Cell =
  | { t: "n"; v: string; s?: number }
  | { t: "s"; v: string }
  | { t: "b"; v: boolean };

/** a value from DuckDB as an Excel cell (null: leave the cell empty) */
export const toCell = (v: any, col: XlsxColumn): Cell | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") {
    const digits = (v < BigInt(0) ? -v : v).toString().length;
    return digits <= MAX_SAFE_DIGITS ? { t: "n", v: v.toString() } : { t: "s", v: v.toString() };
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { t: "s", v: String(v) };
    if (Number.isInteger(v) && Math.abs(v) >= 10 ** MAX_SAFE_DIGITS) {
      return { t: "s", v: BigInt(v).toString() };
    }
    return { t: "n", v: String(v) };
  }
  if (typeof v === "boolean") return { t: "b", v };
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const dateOnly = col.sqlTypeName === "DATE";
    return { t: "n", v: String(excelSerial(v)), s: dateOnly ? S_DATE : S_DATETIME };
  }
  if (typeof v === "string") {
    if (col.sqlTypeName.startsWith("TIME") && !col.sqlTypeName.startsWith("TIMESTAMP")) {
      const m = /^(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(v);
      if (m) {
        const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
        return { t: "n", v: String(secs / 86400), s: S_TIME };
      }
    }
    return { t: "s", v };
  }
  return { t: "s", v: jsonText(v) };
};

const STATIC_PARTS = (sheets: number, cols: number, lastRows: number[]) => {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rns = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const idx = Array.from({ length: sheets }, (_, i) => i);
  const lastCol = columnLetter(Math.max(cols, 1) - 1);
  return {
    "[Content_Types].xml":
      head +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      idx
        .map(
          (i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        )
        .join("") +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      "</Types>",
    "_rels/.rels":
      head +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
      "</Relationships>",
    // no user name, machine name or path: only the application
    "docProps/core.xml":
      head +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Tad MUC</dc:creator></cp:coreProperties>',
    "docProps/app.xml":
      head +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Tad MUC</Application></Properties>',
    "xl/workbook.xml":
      head +
      `<workbook ${ns} ${rns}><sheets>` +
      idx.map((i) => `<sheet name="${sheetName(i)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
      "</sheets><definedNames>" +
      idx
        .map(
          (i) =>
            `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${sheetName(i)}'!$A$1:$${lastCol}$${lastRows[i]}</definedName>`
        )
        .join("") +
      "</definedNames></workbook>",
    "xl/_rels/workbook.xml.rels":
      head +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      idx
        .map(
          (i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
        )
        .join("") +
      `<Relationship Id="rId${sheets + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      "</Relationships>",
    "xl/styles.xml":
      head +
      `<styleSheet ${ns}>` +
      '<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>' +
      '<numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/><numFmt numFmtId="166" formatCode="hh:mm:ss"/></numFmts>' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      "</styleSheet>",
  };
};

export class XlsxWriter {
  private zip = new ZipFile();
  private tmpPath: string;
  private out: fs.WriteStream;
  private done: Promise<void>;
  private sheet: PassThrough | null = null;
  private sheetIdx = -1;
  private rowInSheet = 0;
  private lastRows: number[] = [];
  private widths: number[] | null = null;
  private letters: string[];
  private rows = 0;
  private truncated = 0;
  private failed: Error | null = null;

  constructor(
    private finalPath: string,
    private columns: XlsxColumn[],
    private rowsPerSheet = MAX_DATA_ROWS_PER_SHEET
  ) {
    this.letters = columns.map((_, i) => columnLetter(i));
    this.tmpPath = path.join(
      path.dirname(finalPath),
      `.${path.basename(finalPath)}.tmp-${crypto.randomBytes(6).toString("hex")}`
    );
    this.out = fs.createWriteStream(this.tmpPath, { flags: "wx" });
    this.done = new Promise<void>((resolve, reject) => {
      this.out.on("close", () => resolve());
      this.out.on("error", reject);
      this.zip.outputStream.on("error", reject);
    });
    this.done.catch((e) => {
      this.failed = e;
    });
    this.zip.outputStream.pipe(this.out);
  }

  /** resolves once the temporary file is open (fails fast on a bad folder) */
  async opened(): Promise<void> {
    await Promise.race([once(this.out, "open"), this.done]);
  }

  private async write(s: string) {
    if (this.failed) throw this.failed;
    if (!this.sheet!.write(s)) {
      await Promise.race([once(this.sheet!, "drain"), this.done]);
    }
  }

  private async startSheet(firstRows: any[][]) {
    this.sheetIdx++;
    this.rowInSheet = 0;
    if (this.widths === null) {
      this.widths = this.columns.map((c, i) => {
        let w = c.header.length;
        for (const r of firstRows.slice(0, 1000)) {
          const cell = toCell(r[i], c);
          if (cell) w = Math.max(w, cell.t === "s" ? cell.v.length : cell.t === "n" ? (cell.s ? 19 : cell.v.length) : 5);
        }
        return Math.min(MAX_COL_WIDTH, Math.max(8, w + 2));
      });
    }
    this.sheet = new PassThrough();
    this.zip.addReadStream(this.sheet, `xl/worksheets/sheet${this.sheetIdx + 1}.xml`);
    const cols = this.widths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join("");
    await this.write(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        (cols ? `<cols>${cols}</cols>` : "") +
        "<sheetData>"
    );
    const header = this.columns
      .map((c, i) => `<c r="${this.letters[i]}1" t="inlineStr" s="${S_HEADER}"><is><t xml:space="preserve">${xmlText(c.header)}</t></is></c>`)
      .join("");
    await this.write(`<row r="1">${header}</row>`);
  }

  private async endSheet() {
    if (!this.sheet) return;
    const last = this.rowInSheet + 1;
    this.lastRows.push(last);
    const lastCol = this.letters[this.letters.length - 1] ?? "A";
    await this.write(`</sheetData><autoFilter ref="A1:${lastCol}${last}"/></worksheet>`);
    this.sheet.end();
    this.sheet = null;
  }

  private cellXml(cell: Cell, ref: string): string {
    switch (cell.t) {
      case "n":
        return `<c r="${ref}"${cell.s ? ` s="${cell.s}"` : ""}><v>${cell.v}</v></c>`;
      case "b":
        return `<c r="${ref}" t="b"><v>${cell.v ? 1 : 0}</v></c>`;
      default: {
        let v = cell.v;
        if (v.length > MAX_CELL_CHARS) {
          v = v.slice(0, MAX_CELL_CHARS);
          this.truncated++;
        }
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlText(v)}</t></is></c>`;
      }
    }
  }

  /** rows as arrays of values, in column order */
  async writeRows(rows: any[][]) {
    let i = 0;
    while (i < rows.length) {
      if (this.sheet === null || this.rowInSheet >= this.rowsPerSheet) {
        await this.endSheet();
        await this.startSheet(rows.slice(i));
      }
      const r = this.rowInSheet + 2;
      const cells: string[] = [];
      const row = rows[i];
      for (let c = 0; c < this.columns.length; c++) {
        const cell = toCell(row[c], this.columns[c]);
        if (cell) cells.push(this.cellXml(cell, this.letters[c] + r));
      }
      await this.write(`<row r="${r}">${cells.join("")}</row>`);
      this.rowInSheet++;
      this.rows++;
      i++;
    }
  }

  async finish(): Promise<XlsxResult> {
    if (this.sheet === null && this.sheetIdx < 0) await this.startSheet([]);
    await this.endSheet();
    const sheets = this.sheetIdx + 1;
    const parts = STATIC_PARTS(sheets, this.columns.length, this.lastRows);
    for (const [name, xml] of Object.entries(parts)) {
      this.zip.addBuffer(Buffer.from(xml, "utf8"), name);
    }
    this.zip.end();
    await this.done;
    if (this.failed) throw this.failed;
    await fs.promises.rename(this.tmpPath, this.finalPath);
    return { rows: this.rows, sheets, truncatedCells: this.truncated };
  }

  /** stop and remove the temporary file (nothing is left behind) */
  async abort() {
    try {
      this.sheet?.destroy();
      this.zip.outputStream.unpipe(this.out);
      this.out.destroy();
    } catch (e) {
      // already closed
    }
    await fs.promises.rm(this.tmpPath, { force: true }).catch(() => {});
  }
}
