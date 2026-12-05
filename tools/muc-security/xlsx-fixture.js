/**
 * Synthetic .xlsx writer for the Excel import tests (pure Node: zlib + CRC32).
 *
 *   writeXlsx(path, {
 *     date1904: false,
 *     sheets: [{ name, rows, hidden, startRow, omitRefs, dimension }],
 *     extraEntries: { "xl/evil.xml": "..." },   // raw ZIP entries
 *     replaceEntries: { "xl/workbook.xml": "..." },
 *   })
 *
 * A cell is one of:
 *   null / undefined        empty (not written)
 *   "text"                  shared string
 *   123 / 1.5               number
 *   { date: serial }        number with built-in date format 14 (m/d/yyyy)
 *   { dmy: serial }         number with custom format dd/mm/yyyy
 *   { datetime: serial }    number with built-in format 22 (m/d/yyyy h:mm)
 *   { bool: true }          boolean
 *   { error: "#N/A" }       error value
 *   { inline: "text" }      inline string
 *   { str: "text" }         cached string result of a formula
 *   { raw: "<c .../>" }     raw cell XML
 */
const fs = require("fs");
const zlib = require("zlib");

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** entries: [{ name, data: Buffer|string, store?: boolean }] */
const writeZip = (path, entries) => {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    const comp = e.store ? data : zlib.deflateRawSync(data, { level: 6 });
    const method = e.store ? 0 : 8;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 names
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.declaredSize ?? data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.declaredSize ?? data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  fs.writeFileSync(path, Buffer.concat([...chunks, ...central, end]));
};

// XML turns CR LF into LF; Excel keeps a CR as _x000D_ (and does the same here)
const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r/g, "_x000D_");

const colName = (i) => {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

// style index -> numFmt (see stylesXml)
const STYLE = { date: 1, dmy: 2, datetime: 3 };

const stylesXml = () =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="&quot;Rp&quot;#,##0.00"/></numFmts>
<fonts count="1"><font><sz val="11"/></font></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/><xf numFmtId="165" applyNumberFormat="1"/></cellXfs>
</styleSheet>`;

/**
 * Build the sheet XML. Returns a string (small sheets) - for large sheets
 * pass `rowGen(i)` and `rowCount` instead of `rows`.
 */
const sheetXml = (sheet, sst) => {
  const parts = [];
  parts.push(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
  );
  if (sheet.dimension) parts.push(`<dimension ref="${sheet.dimension}"/>`);
  parts.push("<sheetData>");
  const startRow = sheet.startRow || 1;
  const n = sheet.rows ? sheet.rows.length : sheet.rowCount;
  for (let i = 0; i < n; i++) {
    const row = sheet.rows ? sheet.rows[i] : sheet.rowGen(i);
    if (row == null) continue; // missing row (gap)
    const r = startRow + i;
    const cells = [];
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      if (v === null || v === undefined) continue;
      const ref = sheet.omitRefs ? "" : ` r="${colName(c)}${r}"`;
      if (typeof v === "string") {
        let idx = sst.map.get(v);
        if (idx === undefined) {
          idx = sst.list.length;
          sst.list.push(v);
          sst.map.set(v, idx);
        }
        cells.push(`<c${ref} t="s"><v>${idx}</v></c>`);
      } else if (typeof v === "number") {
        cells.push(`<c${ref}><v>${v}</v></c>`);
      } else if (v.raw) {
        cells.push(v.raw);
      } else if (v.date !== undefined) {
        cells.push(`<c${ref} s="${STYLE.date}"><v>${v.date}</v></c>`);
      } else if (v.dmy !== undefined) {
        cells.push(`<c${ref} s="${STYLE.dmy}"><v>${v.dmy}</v></c>`);
      } else if (v.datetime !== undefined) {
        cells.push(`<c${ref} s="${STYLE.datetime}"><v>${v.datetime}</v></c>`);
      } else if (v.bool !== undefined) {
        cells.push(`<c${ref} t="b"><v>${v.bool ? 1 : 0}</v></c>`);
      } else if (v.error !== undefined) {
        cells.push(`<c${ref} t="e"><v>${esc(v.error)}</v></c>`);
      } else if (v.inline !== undefined) {
        cells.push(`<c${ref} t="inlineStr"><is><t>${esc(v.inline)}</t></is></c>`);
      } else if (v.str !== undefined) {
        cells.push(`<c${ref} t="str"><f>A1</f><v>${esc(v.str)}</v></c>`);
      }
    }
    parts.push(`<row r="${r}">${cells.join("")}</row>`);
  }
  parts.push("</sheetData></worksheet>");
  return parts.join("");
};

const writeXlsx = (path, spec) => {
  const sst = { list: [], map: new Map() };
  const sheetXmls = spec.sheets.map((s) => sheetXml(s, sst));
  const sheetsEl = spec.sheets
    .map(
      (s, i) =>
        `<sheet name="${esc(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`
    )
    .join("");
  const n = spec.sheets.length;
  const entries = [
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr${spec.date1904 ? ' date1904="1"' : ""}/><sheets>${sheetsEl}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      // sheets are stored in reverse file order on purpose: sheet 1 is not sheet1.xml
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${spec.sheets
        .map(
          (s, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${i % 2 ? "/xl/" : ""}worksheets/sheet${n - i}.xml"/>`
        )
        .join("")}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId${n + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: "xl/styles.xml", data: stylesXml() },
  ];
  sheetXmls.forEach((x, i) => entries.push({ name: `xl/worksheets/sheet${n - i}.xml`, data: x }));
  entries.push({
    name: "xl/sharedStrings.xml",
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sst.list.length}" uniqueCount="${sst.list.length}">` +
      sst.list.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("") +
      "</sst>",
  });
  for (const [name, data] of Object.entries(spec.replaceEntries || {})) {
    const e = entries.find((x) => x.name === name);
    if (e) e.data = data;
    else entries.push({ name, data });
  }
  for (const [name, data] of Object.entries(spec.extraEntries || {})) {
    entries.push(typeof data === "object" && !Buffer.isBuffer(data) ? { name, ...data } : { name, data });
  }
  writeZip(path, entries);
};

module.exports = { writeXlsx, writeZip, crc32, colName };
