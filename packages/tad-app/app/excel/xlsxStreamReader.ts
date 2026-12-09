/**
 * Import Data from Excel: streaming .xlsx reader (yauzl + saxes).
 *
 * Runs inside a worker thread. Workbooks come from outside the firm, so the
 * reader treats them as untrusted input:
 *  - ZIP: entries with "..", absolute paths or drive letters are refused, the
 *    number of entries is limited, every part has a size limit and an
 *    unusual compression ratio is refused (ZIP bomb); yauzl checks that an
 *    entry never inflates past its declared size.
 *  - XML: any <!DOCTYPE> (and so any <!ENTITY>) is refused; saxes resolves
 *    no external entities.
 *  - Files are only ever opened for reading.
 *
 * Sheets are streamed row by row; nothing holds a whole sheet in memory.
 * Shared strings are kept in a compact table (one string per 1,024 entries).
 */
import fs from "fs";
import { Readable } from "stream";
import * as yauzl from "yauzl";
import { SaxesParser, SaxesTagPlain } from "saxes";
import {
  CellKind,
  CellValue,
  CSV_NULL_TOKEN,
  SCAN_ROWS,
  SheetColumnPlan,
  SheetImportPlan,
  SheetImportResult,
  SheetScan,
  SOURCE_FILE_COL,
  SOURCE_ROW_COL,
  SOURCE_SHEET_COL,
} from "./excelTypes";
import {
  addToStats,
  classifyNumber,
  classifyNumFmt,
  DateFormatKind,
  decodeExcelEscapes,
  detectHeaderRow,
  emptyStats,
  excelSerialToIso,
  indexToColLetters,
  isoCellToText,
  parseCellRef,
  rowsInDimension,
  StatsWithEmpty,
} from "./excelShared";

// ---------------------------------------------------------------------------
// limits

export const MAX_ZIP_ENTRIES = 5000;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const LIMIT_SMALL_PART = 64 * MiB; // workbook.xml, *.rels, styles.xml
const LIMIT_SHARED_STRINGS = 2 * GiB;
const LIMIT_SHEET = 16 * GiB;
// XML compresses well (20-100x); a ZIP bomb is in the thousands
const MAX_RATIO = 1000;
const RATIO_CHECK_FROM = 64 * MiB;
// longest text kept per cell in a scan / preview (import keeps everything)
const SCAN_CELL_CHARS = 4000;

export class ExcelReadError extends Error {}
export class CancelledError extends Error {
  constructor() {
    super("cancelled");
  }
}

// ---------------------------------------------------------------------------
// ZIP

const isUnsafeEntryName = (name: string): boolean => {
  if (name.length === 0 || name.indexOf("\0") !== -1) return true;
  const n = name.replace(/\\/g, "/");
  if (n.startsWith("/") || /^[A-Za-z]:/.test(n)) return true;
  return n.split("/").some((seg) => seg === "..");
};

const zipErrorMessage = (err: any, fileName: string): string => {
  const msg = String(err?.message ?? err);
  if (/relative path|absolute path|invalid characters/i.test(msg)) {
    return `"${fileName}": arsip berisi path berkas yang tidak aman (mis. "../"), ditolak.`;
  }
  if (/end of central directory|signature/i.test(msg)) {
    return (
      `"${fileName}" bukan file .xlsx yang valid ` +
      `(mungkin format .xls lama, terproteksi password, atau rusak).`
    );
  }
  return `"${fileName}": ${msg}`;
};

export class XlsxArchive {
  private constructor(
    private zip: yauzl.ZipFile,
    private entries: Map<string, yauzl.Entry>,
    private lowerEntries: Map<string, yauzl.Entry>,
    readonly fileName: string
  ) {}

  static open(path: string, fileName: string): Promise<XlsxArchive> {
    return new Promise((resolve, reject) => {
      yauzl.open(
        path,
        {
          lazyEntries: true,
          autoClose: false,
          decodeStrings: true,
          validateEntrySizes: true,
          strictFileNames: false,
        },
        (err, zip) => {
          if (err || !zip) {
            reject(new ExcelReadError(zipErrorMessage(err, fileName)));
            return;
          }
          if (zip.entryCount > MAX_ZIP_ENTRIES) {
            zip.close();
            reject(
              new ExcelReadError(
                `"${fileName}": terlalu banyak entri ZIP (${zip.entryCount} > ${MAX_ZIP_ENTRIES}), ditolak.`
              )
            );
            return;
          }
          const entries = new Map<string, yauzl.Entry>();
          const lower = new Map<string, yauzl.Entry>();
          let failed = false;
          const fail = (e: Error) => {
            if (failed) return;
            failed = true;
            zip.close();
            reject(e);
          };
          zip.on("error", (e) => fail(new ExcelReadError(zipErrorMessage(e, fileName))));
          zip.on("entry", (entry: yauzl.Entry) => {
            if (isUnsafeEntryName(entry.fileName)) {
              fail(
                new ExcelReadError(
                  `"${fileName}": arsip berisi path berkas yang tidak aman ("${entry.fileName.slice(
                    0,
                    80
                  )}"), ditolak.`
                )
              );
              return;
            }
            const name = entry.fileName.replace(/\\/g, "/");
            entries.set(name, entry);
            lower.set(name.toLowerCase(), entry);
            zip.readEntry();
          });
          zip.on("end", () => {
            if (!failed) resolve(new XlsxArchive(zip, entries, lower, fileName));
          });
          zip.readEntry();
        }
      );
    });
  }

  has(name: string): boolean {
    return this.entries.has(name) || this.lowerEntries.has(name.toLowerCase());
  }

  openStream(name: string, limit: number): Promise<Readable> {
    const entry = this.entries.get(name) ?? this.lowerEntries.get(name.toLowerCase());
    if (!entry) {
      return Promise.reject(
        new ExcelReadError(`"${this.fileName}": bagian "${name}" tidak ditemukan.`)
      );
    }
    if (entry.isEncrypted()) {
      return Promise.reject(
        new ExcelReadError(`"${this.fileName}": berkas terenkripsi tidak didukung.`)
      );
    }
    const size = entry.uncompressedSize;
    if (size > limit) {
      return Promise.reject(
        new ExcelReadError(
          `"${this.fileName}": bagian "${name}" terlalu besar (${Math.round(
            size / MiB
          )} MB), ditolak.`
        )
      );
    }
    if (
      size > RATIO_CHECK_FROM &&
      entry.compressedSize > 0 &&
      size / entry.compressedSize > MAX_RATIO
    ) {
      return Promise.reject(
        new ExcelReadError(
          `"${this.fileName}": rasio kompresi "${name}" tidak wajar ` +
            `(${Math.round(size / entry.compressedSize)}x), kemungkinan ZIP bomb; ditolak.`
        )
      );
    }
    return new Promise((resolve, reject) => {
      this.zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) {
          reject(new ExcelReadError(zipErrorMessage(err, this.fileName)));
        } else {
          resolve(stream);
        }
      });
    });
  }

  close(): void {
    try {
      this.zip.close();
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------
// XML

const localName = (name: string): string => {
  const i = name.indexOf(":");
  return i === -1 ? name : name.slice(i + 1);
};

export interface XmlHandlers {
  open?: (name: string, attrs: Record<string, string>) => void;
  close?: (name: string) => void;
  text?: (text: string) => void;
}

export interface XmlController {
  /** stop reading (early exit); the promise resolves */
  stop(): void;
  /** pause / resume the underlying stream (backpressure) */
  pause(): void;
  resume(): void;
}

/**
 * Stream one XML part through saxes. Any DOCTYPE is an error (no DTDs, so no
 * entity expansion / XXE). Handlers may call ctl.stop() to end early.
 */
export const parseXml = (
  stream: Readable,
  partName: string,
  makeHandlers: (ctl: XmlController) => XmlHandlers,
  isCancelled?: () => boolean
): Promise<void> =>
  new Promise((resolve, reject) => {
    const parser = new SaxesParser({ xmlns: false, position: false });
    let done = false;
    let stopped = false;
    let pausedByHandler = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      if (err) {
        stream.destroy();
        reject(err);
      } else {
        resolve();
      }
    };
    const ctl: XmlController = {
      stop: () => {
        stopped = true;
        stream.destroy();
        finish();
      },
      pause: () => {
        pausedByHandler = true;
        stream.pause();
      },
      resume: () => {
        if (pausedByHandler) {
          pausedByHandler = false;
          if (!done) stream.resume();
        }
      },
    };
    const h = makeHandlers(ctl);
    parser.on("doctype", () => {
      throw new ExcelReadError(
        `XML "${partName}" berisi <!DOCTYPE>/<!ENTITY>; ditolak (perlindungan XXE).`
      );
    });
    if (h.open) {
      const open = h.open;
      parser.on("opentag", (tag) => {
        open(localName(tag.name), (tag as SaxesTagPlain).attributes as Record<string, string>);
      });
    }
    if (h.close) {
      const close = h.close;
      parser.on("closetag", (tag) => close(localName(tag.name)));
    }
    if (h.text) {
      parser.on("text", h.text);
      parser.on("cdata", h.text);
    }
    parser.on("error", (e) => {
      throw e;
    });
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (done) return;
      if (isCancelled && isCancelled()) {
        finish(new CancelledError());
        return;
      }
      try {
        // a plain-text check as well, in case a DOCTYPE is split oddly
        if (chunk.indexOf("<!DOCTYPE") !== -1 || chunk.indexOf("<!ENTITY") !== -1) {
          throw new ExcelReadError(
            `XML "${partName}" berisi <!DOCTYPE>/<!ENTITY>; ditolak (perlindungan XXE).`
          );
        }
        parser.write(chunk);
      } catch (e) {
        if (stopped) return;
        finish(
          e instanceof ExcelReadError || e instanceof CancelledError
            ? e
            : new ExcelReadError(`XML "${partName}" tidak valid: ${(e as Error).message}`)
        );
      }
    });
    stream.on("end", () => {
      if (done) return;
      try {
        parser.close();
        finish();
      } catch (e) {
        finish(new ExcelReadError(`XML "${partName}" tidak valid: ${(e as Error).message}`));
      }
    });
    stream.on("error", (e) => {
      if (stopped) return;
      finish(new ExcelReadError(`"${partName}": ${e.message}`));
    });
  });

// ---------------------------------------------------------------------------
// package structure

interface Rel {
  type: string;
  target: string;
  external: boolean;
}

const dirOf = (p: string) => (p.lastIndexOf("/") === -1 ? "" : p.slice(0, p.lastIndexOf("/")));

/** Resolve a relationship target against the part that owns it. */
export const resolvePartPath = (baseDir: string, target: string): string | null => {
  let t = target.replace(/\\/g, "/");
  const segs = t.startsWith("/") ? [] : baseDir.split("/").filter((s) => s !== "");
  for (const seg of t.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segs.length === 0) return null;
      segs.pop();
    } else {
      segs.push(seg);
    }
  }
  return segs.join("/");
};

const relsPathFor = (part: string): string => {
  const d = dirOf(part);
  const base = part.slice(d.length === 0 ? 0 : d.length + 1);
  return (d ? d + "/" : "") + "_rels/" + base + ".rels";
};

const readRels = async (ar: XlsxArchive, relsPath: string): Promise<Map<string, Rel>> => {
  const rels = new Map<string, Rel>();
  if (!ar.has(relsPath)) return rels;
  const st = await ar.openStream(relsPath, LIMIT_SMALL_PART);
  await parseXml(st, relsPath, () => ({
    open: (name, a) => {
      if (name === "Relationship" && a.Id && a.Target) {
        rels.set(a.Id, {
          type: a.Type || "",
          target: a.Target,
          external: a.TargetMode === "External",
        });
      }
    },
  }));
  return rels;
};

export interface SheetRef {
  name: string;
  index: number;
  hidden: boolean;
  path: string;
}

export interface WorkbookInfo {
  date1904: boolean;
  sheets: SheetRef[];
  sharedStringsPath: string | null;
  stylesPath: string | null;
}

export const readWorkbookInfo = async (ar: XlsxArchive): Promise<WorkbookInfo> => {
  const rootRels = await readRels(ar, "_rels/.rels");
  let wbPath = "xl/workbook.xml";
  for (const r of rootRels.values()) {
    if (r.type.endsWith("/officeDocument") && !r.external) {
      wbPath = resolvePartPath("", r.target) ?? wbPath;
    }
  }
  if (!ar.has(wbPath)) {
    throw new ExcelReadError(
      `"${ar.fileName}" bukan workbook Excel (.xlsx): workbook.xml tidak ditemukan.`
    );
  }
  const wbDir = dirOf(wbPath);
  const rels = await readRels(ar, relsPathFor(wbPath));
  let date1904 = false;
  const raw: { name: string; rid: string; hidden: boolean }[] = [];
  const st = await ar.openStream(wbPath, LIMIT_SMALL_PART);
  await parseXml(st, wbPath, () => ({
    open: (name, a) => {
      if (name === "workbookPr") {
        const v = (a.date1904 || "").toLowerCase();
        date1904 = v === "1" || v === "true";
      } else if (name === "sheet") {
        let rid = "";
        for (const k of Object.keys(a)) {
          if (k === "r:id" || (k.endsWith(":id") && !rid)) rid = a[k];
        }
        raw.push({
          name: a.name ?? "",
          rid,
          hidden: a.state === "hidden" || a.state === "veryHidden",
        });
      }
    },
  }));
  const sheets: SheetRef[] = [];
  raw.forEach((s, index) => {
    const rel = rels.get(s.rid);
    if (!rel || rel.external || !rel.type.endsWith("/worksheet")) return; // chart sheets etc.
    const p = resolvePartPath(wbDir, rel.target);
    if (p && ar.has(p)) sheets.push({ name: s.name, index, hidden: s.hidden, path: p });
  });
  let sharedStringsPath: string | null = null;
  let stylesPath: string | null = null;
  for (const r of rels.values()) {
    if (r.external) continue;
    if (r.type.endsWith("/sharedStrings")) sharedStringsPath = resolvePartPath(wbDir, r.target);
    if (r.type.endsWith("/styles")) stylesPath = resolvePartPath(wbDir, r.target);
  }
  if (sharedStringsPath && !ar.has(sharedStringsPath)) sharedStringsPath = null;
  if (stylesPath && !ar.has(stylesPath)) stylesPath = null;
  return { date1904, sheets, sharedStringsPath, stylesPath };
};

/** Date/time kind of every cell style index (s="..."). */
export const readStyles = async (
  ar: XlsxArchive,
  stylesPath: string | null
): Promise<DateFormatKind[]> => {
  const kinds: DateFormatKind[] = [];
  if (!stylesPath) return kinds;
  const fmts = new Map<number, string>();
  const xfIds: number[] = [];
  let inCellXfs = false;
  const st = await ar.openStream(stylesPath, LIMIT_SMALL_PART);
  await parseXml(st, stylesPath, () => ({
    open: (name, a) => {
      if (name === "numFmt" && a.numFmtId != null) {
        fmts.set(parseInt(a.numFmtId, 10), a.formatCode ?? "");
      } else if (name === "cellXfs") {
        inCellXfs = true;
      } else if (name === "xf" && inCellXfs) {
        xfIds.push(parseInt(a.numFmtId ?? "0", 10) || 0);
      }
    },
    close: (name) => {
      if (name === "cellXfs") inCellXfs = false;
    },
  }));
  for (const id of xfIds) kinds.push(classifyNumFmt(id, fmts.get(id)));
  return kinds;
};

// ---------------------------------------------------------------------------
// shared strings

/** Compact shared-string table: 1,024 strings per joined block. */
export class SharedStringTable {
  private blocks: string[] = [];
  private offsets: Uint32Array[] = [];
  private pending: string[] = [];
  count = 0;

  add(s: string) {
    this.pending.push(s);
    this.count++;
    if (this.pending.length === 1024) this.seal();
  }

  private seal() {
    const offs = new Uint32Array(this.pending.length + 1);
    let pos = 0;
    for (let i = 0; i < this.pending.length; i++) {
      offs[i] = pos;
      pos += this.pending[i].length;
    }
    offs[this.pending.length] = pos;
    this.blocks.push(this.pending.join(""));
    this.offsets.push(offs);
    this.pending = [];
  }

  get(i: number): string | undefined {
    if (i < 0 || i >= this.count) return undefined;
    const b = i >> 10;
    const j = i & 1023;
    if (b === this.blocks.length) return this.pending[j];
    const offs = this.offsets[b];
    return this.blocks[b].slice(offs[j], offs[j + 1]);
  }
}

export interface StringLookup {
  get(i: number): string | undefined;
}

/**
 * Read sharedStrings.xml. With `needed`, only those indexes are kept and
 * reading stops after the highest one (used by the quick scan).
 */
export const readSharedStrings = async (
  ar: XlsxArchive,
  path: string | null,
  needed?: Set<number>,
  isCancelled?: () => boolean
): Promise<StringLookup> => {
  const table = new SharedStringTable();
  const picked = new Map<number, string>();
  if (!path) return needed ? { get: (i) => picked.get(i) } : table;
  let maxNeeded = -1;
  if (needed) {
    if (needed.size === 0) return { get: () => undefined };
    needed.forEach((i) => {
      if (i > maxNeeded) maxNeeded = i;
    });
  }
  let index = 0;
  let inSi = false;
  let inT = false;
  let rph = 0;
  let parts: string[] = [];
  const st = await ar.openStream(path, LIMIT_SHARED_STRINGS);
  await parseXml(
    st,
    path,
    (ctl) => ({
      open: (name) => {
        if (name === "si") {
          inSi = true;
          parts = [];
        } else if (inSi && name === "rPh") {
          rph++; // phonetic guide text is not part of the value
        } else if (inSi && name === "t" && rph === 0) {
          inT = true;
        }
      },
      close: (name) => {
        if (name === "t") inT = false;
        else if (name === "rPh") rph--;
        else if (name === "si") {
          inSi = false;
          const s = decodeExcelEscapes(parts.join(""));
          if (needed) {
            if (needed.has(index)) picked.set(index, s.slice(0, SCAN_CELL_CHARS));
            if (index >= maxNeeded) {
              index++;
              ctl.stop();
              return;
            }
          } else {
            table.add(s);
          }
          index++;
        }
      },
      text: (t) => {
        if (inT) parts.push(t);
      },
    }),
    isCancelled
  );
  return needed ? { get: (i) => picked.get(i) } : table;
};

// ---------------------------------------------------------------------------
// sheet rows

interface RawCell {
  col: number;
  t: string;
  s: number;
  v: string | null;
  inline: string | null;
}

interface SheetStreamHandlers {
  onDimension?: (ref: string) => void;
  /** return false to stop reading */
  onRow: (rowNum: number, cells: RawCell[]) => boolean | void;
}

/** Stream <sheetData> rows of one worksheet part. */
const streamSheet = async (
  ar: XlsxArchive,
  sheetPath: string,
  handlers: SheetStreamHandlers,
  isCancelled?: () => boolean,
  ctlOut?: (ctl: XmlController) => void
): Promise<void> => {
  let rowNum = 0;
  let cells: RawCell[] = [];
  let inRow = false;
  let colCursor = -1;
  let cur: RawCell | null = null;
  let inV = false;
  let inIs = false;
  let inT = false;
  let rph = 0;
  let vParts: string[] = [];
  let iParts: string[] = [];
  const st = await ar.openStream(sheetPath, LIMIT_SHEET);
  await parseXml(
    st,
    sheetPath,
    (ctl) => {
      if (ctlOut) ctlOut(ctl);
      return {
        open: (name, a) => {
          switch (name) {
            case "row": {
              const r = a.r != null ? parseInt(a.r, 10) : NaN;
              rowNum = Number.isFinite(r) && r > rowNum ? r : rowNum + 1;
              cells = [];
              colCursor = -1;
              inRow = true;
              break;
            }
            case "c": {
              if (!inRow) break;
              let col = colCursor + 1;
              if (a.r) {
                const ref = parseCellRef(a.r);
                if (ref) col = ref.col;
              }
              colCursor = col;
              cur = {
                col,
                t: a.t || "n",
                s: a.s ? parseInt(a.s, 10) || 0 : 0,
                v: null,
                inline: null,
              };
              vParts = [];
              iParts = [];
              break;
            }
            case "v":
              if (cur) {
                inV = true;
                vParts = [];
              }
              break;
            case "is":
              if (cur) inIs = true;
              break;
            case "rPh":
              if (inIs) rph++;
              break;
            case "t":
              if (inIs && rph === 0) inT = true;
              break;
            case "dimension":
              if (a.ref && handlers.onDimension) handlers.onDimension(a.ref);
              break;
          }
        },
        close: (name) => {
          switch (name) {
            case "v":
              if (cur && inV) cur.v = vParts.join("");
              inV = false;
              break;
            case "t":
              inT = false;
              break;
            case "rPh":
              if (inIs) rph--;
              break;
            case "is":
              if (cur) cur.inline = iParts.join("");
              inIs = false;
              break;
            case "c":
              if (cur) cells.push(cur);
              cur = null;
              break;
            case "row":
              inRow = false;
              if (handlers.onRow(rowNum, cells) === false) {
                ctl.stop();
              }
              break;
          }
        },
        text: (t) => {
          if (inV) vParts.push(t);
          else if (inT) iParts.push(t);
        },
      };
    },
    isCancelled
  );
};

/** Turn a raw cell into its value text and kind. */
const resolveCell = (
  c: RawCell,
  strings: StringLookup,
  styleKinds: DateFormatKind[],
  date1904: boolean
): { value: CellValue; kind: CellKind } | null => {
  switch (c.t) {
    case "s": {
      if (c.v == null || c.v === "") return null;
      const s = strings.get(parseInt(c.v, 10));
      return { value: s ?? "", kind: "text" };
    }
    case "inlineStr":
      return { value: decodeExcelEscapes(c.inline ?? c.v ?? ""), kind: "text" };
    case "str":
      return { value: decodeExcelEscapes(c.v ?? ""), kind: "text" };
    case "b": {
      const v = (c.v ?? "").trim().toLowerCase();
      if (v === "1" || v === "true") return { value: "TRUE", kind: "bool" };
      if (v === "0" || v === "false") return { value: "FALSE", kind: "bool" };
      if (c.v == null) return null;
      return { value: c.v, kind: "text" };
    }
    case "e":
      return c.v == null ? null : { value: c.v, kind: "error" };
    case "d": {
      if (c.v == null || c.v === "") return null;
      const iso = isoCellToText(c.v);
      return iso ? { value: iso.text, kind: iso.kind } : { value: c.v, kind: "text" };
    }
    default: {
      if (c.v == null) return null;
      const v = c.v.trim();
      if (v === "") return null;
      const num = classifyNumber(v);
      if (num == null) return { value: c.v, kind: "text" };
      const dk = styleKinds[c.s];
      if (dk) {
        const iso = excelSerialToIso(Number(v), date1904, dk);
        if (iso) return { value: iso.text, kind: iso.kind };
      }
      return { value: v, kind: num };
    }
  }
};

// ---------------------------------------------------------------------------
// scan / preview

export interface ScanOptions {
  maxRows?: number;
  /** only these sheets (by name); all when omitted */
  sheetNames?: string[];
  isCancelled?: () => boolean;
}

/**
 * Sheet list and the first rows of each sheet, without reading whole sheets:
 * the first rows are read raw, then only the shared strings they use.
 */
export const scanWorkbook = async (
  path: string,
  fileName: string,
  opts: ScanOptions = {}
): Promise<SheetScan[]> => {
  const maxRows = Math.max(1, opts.maxRows ?? SCAN_ROWS);
  const ar = await XlsxArchive.open(path, fileName);
  try {
    const wb = await readWorkbookInfo(ar);
    const styleKinds = await readStyles(ar, wb.stylesPath);
    const wanted = opts.sheetNames
      ? wb.sheets.filter((s) => opts.sheetNames!.includes(s.name))
      : wb.sheets;
    const rawSheets: {
      ref: SheetRef;
      dim: string | null;
      rows: { rowNum: number; cells: RawCell[] }[];
      truncated: boolean;
    }[] = [];
    const needed = new Set<number>();
    for (const ref of wanted) {
      let dim: string | null = null;
      const rows: { rowNum: number; cells: RawCell[] }[] = [];
      let truncated = false;
      await streamSheet(
        ar,
        ref.path,
        {
          onDimension: (d) => (dim = d),
          onRow: (rowNum, cells) => {
            if (rowNum > maxRows) {
              truncated = true;
              return false;
            }
            rows.push({ rowNum, cells });
            for (const c of cells) {
              if (c.t === "s" && c.v != null && c.v !== "") {
                const i = parseInt(c.v, 10);
                if (Number.isFinite(i)) needed.add(i);
              }
            }
          },
        },
        opts.isCancelled
      );
      rawSheets.push({ ref, dim, rows, truncated });
    }
    const strings = await readSharedStrings(ar, wb.sharedStringsPath, needed, opts.isCancelled);
    return rawSheets.map(({ ref, dim, rows, truncated }) => {
      const lastRow = rows.length ? rows[rows.length - 1].rowNum : 0;
      const nRows = Math.min(maxRows, lastRow);
      const outRows: CellValue[][] = [];
      const outKinds: (CellKind | null)[][] = [];
      for (let i = 0; i < nRows; i++) {
        outRows.push([]);
        outKinds.push([]);
      }
      for (const { rowNum, cells } of rows) {
        const vr = outRows[rowNum - 1];
        const kr = outKinds[rowNum - 1];
        for (const c of cells) {
          const res = resolveCell(c, strings, styleKinds, wb.date1904);
          if (!res) continue;
          while (vr.length < c.col) {
            vr.push(null);
            kr.push(null);
          }
          const val = res.value != null && res.value.length > SCAN_CELL_CHARS
            ? res.value.slice(0, SCAN_CELL_CHARS)
            : res.value;
          vr[c.col] = val;
          kr[c.col] = res.kind;
        }
      }
      // normalise holes from sparse assignment
      for (let i = 0; i < outRows.length; i++) {
        const vr = outRows[i];
        for (let j = 0; j < vr.length; j++) {
          if (vr[j] === undefined) {
            vr[j] = null;
            outKinds[i][j] = null;
          }
        }
      }
      return {
        sheetName: ref.name,
        sheetIndex: ref.index,
        hidden: ref.hidden,
        dimensionRef: dim,
        estimatedRows: rowsInDimension(dim),
        detectedHeaderRow: detectHeaderRow(outRows, outKinds),
        rows: outRows,
        kinds: outKinds,
        truncated,
        date1904: wb.date1904,
      };
    });
  } finally {
    ar.close();
  }
};

// ---------------------------------------------------------------------------
// import: one workbook -> one temp CSV per sheet

export interface ImportHooks {
  isCancelled: () => boolean;
  onProgress: (sheetName: string, rows: number) => void;
  /** called as soon as a sheet's CSV is complete */
  onSheetDone?: (result: SheetImportResult) => void;
}

const csvQuote = (s: string): string =>
  s.indexOf('"') === -1 ? '"' + s + '"' : '"' + s.replace(/"/g, '""') + '"';

const closeStream = (ws: fs.WriteStream): Promise<void> =>
  new Promise((resolve, reject) => {
    ws.end(() => resolve());
    ws.once("error", reject);
  });

export const importWorkbookSheets = async (
  path: string,
  fileLabel: string,
  plans: SheetImportPlan[],
  opts: { skipEmptyRows: boolean; addSourceColumns: boolean },
  hooks: ImportHooks
): Promise<SheetImportResult[]> => {
  const ar = await XlsxArchive.open(path, fileLabel);
  let strings: StringLookup | null = null;
  try {
    const wb = await readWorkbookInfo(ar);
    const styleKinds = await readStyles(ar, wb.stylesPath);
    strings = await readSharedStrings(ar, wb.sharedStringsPath, undefined, hooks.isCancelled);
    const results: SheetImportResult[] = [];
    for (const plan of plans) {
      const ref = wb.sheets.find((s) => s.name === plan.sheetName);
      if (!ref) {
        throw new ExcelReadError(`"${fileLabel}": sheet "${plan.sheetName}" tidak ditemukan.`);
      }
      const res = await importOneSheet(
        ar, ref, plan, fileLabel, strings, styleKinds, wb.date1904, opts, hooks
      );
      results.push(res);
      if (hooks.onSheetDone) hooks.onSheetDone(res);
    }
    return results;
  } finally {
    strings = null; // let the shared strings go before the next workbook
    ar.close();
  }
};

const importOneSheet = async (
  ar: XlsxArchive,
  ref: SheetRef,
  plan: SheetImportPlan,
  fileLabel: string,
  strings: StringLookup,
  styleKinds: DateFormatKind[],
  date1904: boolean,
  opts: { skipEmptyRows: boolean; addSourceColumns: boolean },
  hooks: ImportHooks
): Promise<SheetImportResult> => {
  const cols: SheetColumnPlan[] = plan.columns;
  const width = plan.width;
  const stats: { [o: string]: StatsWithEmpty } = {};
  cols.forEach((c) => (stats[c.output] = emptyStats()));
  const ws = fs.createWriteStream(plan.csvPath, { flags: "wx", highWaterMark: 1 << 20 });
  const wsError = new Promise<never>((_r, reject) => ws.once("error", reject));
  wsError.catch(() => undefined);

  const header = cols.map((c) => csvQuote(c.output));
  const srcFile = csvQuote(fileLabel);
  const srcSheet = csvQuote(plan.sheetName);
  if (opts.addSourceColumns) {
    header.push(csvQuote(SOURCE_FILE_COL), csvQuote(SOURCE_SHEET_COL), csvQuote(SOURCE_ROW_COL));
  }
  let buf: string[] = [header.join(",")];
  let bufChars = buf[0].length;
  let rowCount = 0;
  let skippedEmptyRows = 0;
  let cellsOutside = 0;
  let firstOutside: string | null = null;
  let lastRowNum = plan.headerRow;
  let lastReport = 0;
  let pendingWrite: Promise<void> = Promise.resolve();
  let writeFailed: Error | null = null;
  let ctl: XmlController | null = null;

  const vals: (CellValue)[] = new Array(width).fill(null);
  const kinds: (CellKind | null)[] = new Array(width).fill(null);
  const nullRow = cols.map(() => CSV_NULL_TOKEN);

  const flush = () => {
    if (buf.length === 0) return;
    const data = buf.join("\n") + "\n";
    buf = [];
    bufChars = 0;
    if (!ws.write(data, "utf8")) {
      ctl?.pause();
      pendingWrite = new Promise((resolve) => {
        ws.once("drain", () => {
          ctl?.resume();
          resolve();
        });
      });
    }
  };

  const emitLine = (line: string) => {
    buf.push(line);
    bufChars += line.length;
    if (bufChars > 1 << 20) flush();
  };

  const sourceTail = (rowNum: number) =>
    opts.addSourceColumns ? `,${srcFile},${srcSheet},${rowNum}` : "";

  try {
    await streamSheet(
      ar,
      ref.path,
      {
        onRow: (rowNum, cells) => {
          if (rowNum <= plan.headerRow) return;
          if (writeFailed) return false;
          for (let i = 0; i < width; i++) {
            vals[i] = null;
            kinds[i] = null;
          }
          let filled = false;
          let outside = 0;
          for (const c of cells) {
            const res = resolveCell(c, strings, styleKinds, date1904);
            if (!res || res.value == null) continue;
            if (c.col >= width) {
              if (res.value !== "") {
                outside++;
                if (!firstOutside) firstOutside = indexToColLetters(c.col) + rowNum;
              }
              continue;
            }
            vals[c.col] = res.value;
            kinds[c.col] = res.kind;
            if (res.value !== "") filled = true;
          }
          cellsOutside += outside;
          if (!filled && outside === 0 && opts.skipEmptyRows) {
            skippedEmptyRows++;
            lastRowNum = rowNum;
            return;
          }
          if (!opts.skipEmptyRows) {
            // rows Excel left out of the XML are empty rows too
            for (let r = lastRowNum + 1; r < rowNum; r++) {
              emitLine(nullRow.join(",") + sourceTail(r));
              rowCount++;
            }
          }
          lastRowNum = rowNum;
          const parts: string[] = new Array(cols.length);
          for (let j = 0; j < cols.length; j++) {
            const ci = cols[j].index;
            const v = vals[ci];
            if (v == null) {
              parts[j] = CSV_NULL_TOKEN;
            } else {
              parts[j] = csvQuote(v);
              addToStats(stats[cols[j].output], kinds[ci] ?? "text", v, date1904);
            }
          }
          emitLine(parts.join(",") + sourceTail(rowNum));
          rowCount++;
          if (rowCount - lastReport >= 20000) {
            lastReport = rowCount;
            hooks.onProgress(plan.sheetName, rowCount);
          }
        },
      },
      hooks.isCancelled,
      (c) => (ctl = c)
    );
    if (hooks.isCancelled()) throw new CancelledError();
    flush();
    await pendingWrite;
    await Promise.race([closeStream(ws), wsError]);
  } catch (e) {
    ws.destroy();
    throw e;
  }
  hooks.onProgress(plan.sheetName, rowCount);
  return {
    sheetName: plan.sheetName,
    rowCount,
    stats,
    cellsOutsideHeader: cellsOutside,
    firstCellOutsideHeader: firstOutside,
    skippedEmptyRows,
  };
};
