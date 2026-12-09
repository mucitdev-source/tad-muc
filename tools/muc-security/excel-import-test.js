/**
 * Regression / security test for "Import Data from Excel"
 * (docs/PRD-excel-import.md, section 7).
 *
 * Runs the real reader (packages/tad-app/app/excel/*.ts, transpiled on the
 * fly), the worker pool and the DuckDB merge against synthetic .xlsx files
 * written by xlsx-fixture.js, then opens the result through reltab-duckdb
 * exactly as Tad does.
 *
 * usage (after building packages/reltab and packages/reltab-duckdb):
 *   node tools/muc-security/excel-import-test.js            all sections
 *   node tools/muc-security/excel-import-test.js --quick    skip the 1M-row run
 */
const path = require("path");
const fs = require("fs");
const os = require("os");

const { Worker } = require("worker_threads");
const { loadTs, ROOT, APP } = require("./ts-loader");
const { writeXlsx, writeZip } = require("./xlsx-fixture");
const QUICK = process.argv.includes("--quick");

const EXCEL_DIR = path.join(APP, "app", "excel");
const SH = loadTs(path.join(EXCEL_DIR, "excelShared.ts"));
const TY = loadTs(path.join(EXCEL_DIR, "excelTypes.ts"));
const RD = loadTs(path.join(EXCEL_DIR, "xlsxStreamReader.ts"));
const OR = loadTs(path.join(EXCEL_DIR, "excelImportOrchestrator.ts"));
const R = require(path.join(ROOT, "packages", "reltab", "dist", "reltab.js"));
const RDD = require(path.join(ROOT, "packages", "reltab-duckdb", "dist", "reltab-duckdb.js"));
const { Database } = require(require.resolve("duckdb-async", { paths: [path.join(ROOT, "packages", "reltab-duckdb")] }));
require(require.resolve("loglevel", { paths: [path.join(ROOT, "packages", "reltab-duckdb")] })).setLevel("warn");

// the worker runs the real worker entry, transpiled by the same loader
const LOADER = path.join(__dirname, "ts-loader.js");
const WORKER_TS = path.join(EXCEL_DIR, "excelImportWorker.ts");
const testWorkerFactory = () =>
  new Worker(`require(${JSON.stringify(LOADER)}).loadTs(${JSON.stringify(WORKER_TS)});`, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 1536 },
  });

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  const d = detail === undefined ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${d ? "  -> " + d.slice(0, 300) : ""}`);
};
const expectReject = async (name, p, re) => {
  let msg = null;
  try {
    await p;
  } catch (e) {
    msg = String(e.message || e);
  }
  check(name, msg != null && (!re || re.test(msg)), msg == null ? "not rejected" : msg);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tad-xlsx-test-"));
const fx = (n) => path.join(tmp, n);

const KOP_ROWS = [
  ["PT KLIEN CONTOH TBK"],
  ["General Ledger"],
  ["Periode: Januari 2024"],
  [],
];

const section1 = async () => {
  console.log("Phase 1 - shared helpers:");
  check("column letters", SH.colLettersToIndex("A") === 0 && SH.colLettersToIndex("AA") === 26 &&
    SH.indexToColLetters(26) === "AA" && SH.parseCellRef("AA15").col === 26 && SH.parseCellRef("AA15").row === 15);
  const d = (s, w, k = "date") => (SH.excelSerialToIso(s, w, k) || {}).text;
  check("serial 45322 (1900) = 2024-01-31", d(45322, false) === "2024-01-31", d(45322, false));
  check("serial 1 = 1900-01-01, 59 = 1900-02-28, 61 = 1900-03-01",
    d(1, false) === "1900-01-01" && d(59, false) === "1900-02-28" && d(61, false) === "1900-03-01");
  check("serial 60 (Excel's 1900-02-29) is not a date", SH.excelSerialToIso(60, false, "date") === null);
  check("1904 system: 0 = 1904-01-01, 43860 = 2024-01-31", d(0, true) === "1904-01-01" && d(43860, true) === "2024-01-31");
  check("timestamp with milliseconds", d(45322.34375 + 0.25 / 86400, false, "timestamp") === "2024-01-31 08:15:00.250",
    d(45322.34375 + 0.25 / 86400, false, "timestamp"));
  const fc = SH.classifyFormatCode;
  check("custom formats: dd/mm/yyyy, [$-421]dd mmmm yyyy, mmm-yy -> date",
    fc("dd/mm/yyyy") === "date" && fc("[$-421]dd mmmm yyyy") === "date" && fc("mmm-yy") === "date");
  check("custom formats: yyyy-mm-dd hh:mm -> timestamp, h:mm AM/PM / [h]:mm:ss -> time",
    fc("yyyy-mm-dd hh:mm") === "timestamp" && fc("h:mm AM/PM") === "time" && fc("[h]:mm:ss") === "time");
  check('number formats are not dates: "Rp"#,##0.00, #,##0;[Red]-#,##0, 0.00E+00, @',
    fc('"Rp"#,##0.00') === null && fc("#,##0;[Red]-#,##0") === null && fc("0.00E+00") === null && fc("@") === null);
  check("built-in numFmtId 14 / 22 / 20", SH.classifyNumFmt(14) === "date" && SH.classifyNumFmt(22) === "timestamp" &&
    SH.classifyNumFmt(20) === "time" && SH.classifyNumFmt(4) === null);
  check("BIGINT range", SH.isInt64String("9223372036854775807") && !SH.isInt64String("9223372036854775808") &&
    SH.isInt64String("-9223372036854775808") && !SH.isInt64String("1.5"));

  const st = (kv) => Object.assign(SH.emptyStats(), kv);
  const rt = (kv) => SH.resolveType(st(kv)).type;
  check("type rules: ints -> BIGINT, ints+floats -> DOUBLE", rt({ totalNonNull: 3, intCount: 3 }) === "BIGINT" &&
    rt({ totalNonNull: 3, intCount: 2, floatCount: 1 }) === "DOUBLE");
  check("type rules: date -> DATE, date+timestamp -> TIMESTAMP, bool -> BOOLEAN",
    rt({ totalNonNull: 2, dateCount: 2 }) === "DATE" && rt({ totalNonNull: 2, dateCount: 1, timestampCount: 1 }) === "TIMESTAMP" &&
    rt({ totalNonNull: 1, boolCount: 1 }) === "BOOLEAN");
  check("type rules: number + text / error / leading zero / number+date / all-null -> VARCHAR",
    rt({ totalNonNull: 2, intCount: 1, textCount: 1 }) === "VARCHAR" &&
    rt({ totalNonNull: 2, intCount: 1, textCount: 1, errorCount: 1 }) === "VARCHAR" &&
    rt({ totalNonNull: 1, textCount: 1, leadingZeroCount: 1 }) === "VARCHAR" &&
    rt({ totalNonNull: 2, intCount: 1, dateCount: 1 }) === "VARCHAR" && rt({}) === "VARCHAR");
  check("type rules: dates + plain date serials -> DATE; + other ints / floats -> VARCHAR",
    rt({ totalNonNull: 2, intCount: 1, serialDateCount: 1, dateCount: 1 }) === "DATE" &&
    rt({ totalNonNull: 3, intCount: 2, serialDateCount: 1, dateCount: 1 }) === "VARCHAR" &&
    rt({ totalNonNull: 3, intCount: 1, serialDateCount: 1, floatCount: 1, dateCount: 1 }) === "VARCHAR" &&
    rt({ totalNonNull: 2, intCount: 2, serialDateCount: 2 }) === "BIGINT");
  const sd = SH.emptyStats();
  SH.addToStats(sd, "int", "45657"); SH.addToStats(sd, "int", "1000"); SH.addToStats(sd, "int", "45657", true);
  check("serial-like ints counted only in the 1950..2100 range, 1900 system", sd.intCount === 3 && sd.serialDateCount === 1, sd);
  const docNo = SH.resolveType(st({ totalNonNull: 4, intCount: 3, serialDateCount: 3, dateCount: 1 }));
  check("type rules: a few dates among many serial-like numbers -> VARCHAR with the reason",
    docNo.type === "VARCHAR" && /serial tanggal \(3x\).*berformat \(1x\)/.test(docNo.reasons.join()) &&
    rt({ totalNonNull: 3, intCount: 2, serialDateCount: 2, dateCount: 1 }) === "DATE", docNo);
  const s1904 = SH.sampleStatsFor([["Tgl"], ["45657"]], [[null], ["int"]], 1, 1, true);
  check("sample stats of a 1904 workbook do not count serials", s1904[0].intCount === 1 && s1904[0].serialDateCount === 0, s1904);
  const names = SH.normalizeHeaderNames([" Akun ", null, "akun", "_source_file", "Dokumen\nRef"], 6, true);
  check("header names: trim, Column_N, case-insensitive duplicates, audit names kept free",
    JSON.stringify(names) === JSON.stringify(["Akun", "Column_2", "akun_2", "_source_file_2", "Dokumen Ref", "Column_6"]),
    names);
  const kop = [...KOP_ROWS, ["Tanggal", "Akun", "Dokumen Ref", "Debit"], ["2024-01-01", "00101", "INV-1", "10"]];
  check("header detection skips the 4 title rows", SH.detectHeaderRow(kop) === 5, SH.detectHeaderRow(kop));
  check("header detection on a plain table", SH.detectHeaderRow([["a", "b"], ["1", "2"]]) === 1);

  console.log("");
  console.log("Phase 1 - streaming .xlsx reader:");
  writeXlsx(fx("gl_jan.xlsx"), {
    sheets: [
      {
        name: "Januari",
        dimension: "A1:E8",
        rows: [
          ...KOP_ROWS,
          ["Tanggal", "Akun", "Dokumen Ref ", "Debit", "Catatan"],
          [{ date: 45292 }, "00101", "INV-1", 1000, { inline: 'Baris "1"\nke dua' }],
          [{ dmy: 45293 }, "01020", null, 2500.5, { str: "=formula" }],
          [{ datetime: 45294.5 }, "00103", "INV-3", 0, { bool: true }],
        ],
      },
      { name: "Summary", rows: [["Total", 3500.5]] },
      { name: "Tersembunyi", hidden: true, omitRefs: true, rows: [["x", "y"], [1, { error: "#N/A" }]] },
    ],
  });
  const scan = await RD.scanWorkbook(fx("gl_jan.xlsx"), "gl_jan.xlsx");
  check("sheet names in workbook order (rels point to reversed files)",
    scan.map((s) => s.sheetName).join(",") === "Januari,Summary,Tersembunyi", scan.map((s) => s.sheetName));
  const jan = scan[0];
  check("hidden sheet flagged", scan[2].hidden === true && scan[0].hidden === false);
  check("detected header row 5", jan.detectedHeaderRow === 5, jan.detectedHeaderRow);
  check("dimension -> estimated rows", jan.estimatedRows === 8, jan.estimatedRows);
  check("dates: built-in 14, custom dd/mm/yyyy, built-in 22",
    jan.rows[5][0] === "2024-01-01" && jan.rows[6][0] === "2024-01-02" && jan.rows[7][0] === "2024-01-03 12:00:00",
    [jan.rows[5][0], jan.rows[6][0], jan.rows[7][0]]);
  check("leading zeros kept as text", jan.rows[5][1] === "00101" && jan.kinds[5][1] === "text");
  check("number kinds", jan.kinds[5][3] === "int" && jan.kinds[6][3] === "float" && jan.rows[6][3] === "2500.5");
  check("inline string with quote + line break, formula string, boolean",
    jan.rows[5][4] === 'Baris "1"\nke dua' && jan.rows[6][4] === "=formula" && jan.rows[7][4] === "TRUE");
  check("empty cell stays null (row 7 'Dokumen Ref')", jan.rows[6][2] === null);
  check("cells without r= are placed by position, error value kept",
    scan[2].rows[1][0] === "1" && scan[2].rows[1][1] === "#N/A" && scan[2].kinds[1][1] === "error", scan[2].rows);

  writeXlsx(fx("mac1904.xlsx"), { date1904: true, sheets: [{ name: "S", rows: [["Tgl"], [{ date: 43860 }]] }] });
  const mac = await RD.scanWorkbook(fx("mac1904.xlsx"), "mac1904.xlsx");
  check("date1904 workbook", mac[0].rows[1][0] === "2024-01-31", mac[0].rows[1][0]);

  // ---- untrusted input ----
  writeXlsx(fx("xxe.xlsx"), {
    sheets: [{ name: "S", rows: [["a"]] }],
    replaceEntries: {
      "xl/sharedStrings.xml":
        '<?xml version="1.0"?><!DOCTYPE sst [<!ENTITY xxe SYSTEM "file:///C:/Windows/win.ini">]>' +
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>&xxe;</t></si></sst>',
    },
  });
  await expectReject("XXE: <!DOCTYPE>/<!ENTITY> in sharedStrings.xml is refused",
    RD.scanWorkbook(fx("xxe.xlsx"), "xxe.xlsx"), /DOCTYPE|ENTITY/);
  writeXlsx(fx("xxe2.xlsx"), {
    sheets: [{ name: "S", rows: [["a"]] }],
    replaceEntries: {
      "xl/workbook.xml":
        '<?xml version="1.0"?><!DOCTYPE lol [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><workbook/>',
    },
  });
  await expectReject("billion-laughs DOCTYPE in workbook.xml is refused",
    RD.scanWorkbook(fx("xxe2.xlsx"), "xxe2.xlsx"), /DOCTYPE|ENTITY/);
  writeXlsx(fx("traversal.xlsx"), {
    sheets: [{ name: "S", rows: [["a"]] }],
    extraEntries: { "../../evil.xml": "<x/>" },
  });
  await expectReject("ZIP entry ../../evil.xml is refused",
    RD.scanWorkbook(fx("traversal.xlsx"), "traversal.xlsx"), /tidak aman/);
  writeXlsx(fx("abs.xlsx"), { sheets: [{ name: "S", rows: [["a"]] }], extraEntries: { "C:/evil.xml": "<x/>" } });
  await expectReject("ZIP entry with a drive letter is refused", RD.scanWorkbook(fx("abs.xlsx"), "abs.xlsx"), /tidak aman/);
  {
    const many = [];
    for (let i = 0; i < 5001; i++) many.push({ name: `x/${i}.xml`, data: "<x/>", store: true });
    writeZip(fx("many.xlsx"), many);
    await expectReject("more than 5,000 ZIP entries is refused", RD.scanWorkbook(fx("many.xlsx"), "many.xlsx"), /entri/);
  }
  {
    const pad = " ".repeat(80 * 1024 * 1024);
    writeXlsx(fx("bomb.xlsx"), {
      sheets: [{ name: "S", rows: [["a"]] }],
      replaceEntries: {
        "xl/worksheets/sheet1.xml":
          '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          pad + "<sheetData/></worksheet>",
      },
    });
    await expectReject("ZIP bomb (80 MB of XML compressed > 1000x) is refused",
      RD.scanWorkbook(fx("bomb.xlsx"), "bomb.xlsx"), /ZIP bomb|rasio/);
  }
  fs.writeFileSync(fx("notzip.xlsx"), "this is not a zip file");
  await expectReject("a non-ZIP .xlsx gives a clear message", RD.scanWorkbook(fx("notzip.xlsx"), "notzip.xlsx"), /bukan file \.xlsx/);

  // ---- stream to CSV ----
  const csvPath = fx("jan.csv");
  const res = await RD.importWorkbookSheets(fx("gl_jan.xlsx"), "gl_jan.xlsx", [{
    sheetName: "Januari", headerRow: 5, width: 5, csvPath,
    columns: [0, 1, 2, 3, 4].map((i) => ({ index: i, output: ["Tanggal", "Akun", "Dokumen Ref", "Debit", "Catatan"][i] })),
  }], { skipEmptyRows: true, addSourceColumns: true }, { isCancelled: () => false, onProgress: () => {} });
  const csv = fs.readFileSync(csvPath, "utf8").split("\n");
  check("CSV header + audit columns", csv[0] === '"Tanggal","Akun","Dokumen Ref","Debit","Catatan","_source_file","_source_sheet","_source_row"', csv[0]);
  check("CSV rows: null token unquoted, values quoted, Excel row number",
    csv.includes('"2024-01-02","01020",__TAD_EXCEL_NULL__,"2500.5","=formula","gl_jan.xlsx","Januari",7') &&
    csv[1] === '"2024-01-01","00101","INV-1","1000","Baris ""1""', csv.slice(1, 4));
  check("column stats from every row", res[0].rowCount === 3 && res[0].stats.Debit.intCount === 2 &&
    res[0].stats.Debit.floatCount === 1 && res[0].stats.Akun.leadingZeroCount === 3, res[0].stats.Debit);
};

// ---------------------------------------------------------------------------
// Phase 2: worker pool + DuckDB merge

const pool = new OR.WorkerPool(testWorkerFactory, 3);
let fileSeq = 0;

/** scan + select + import; returns { summary, rows, types } */
const importFiles = async (paths, opts = {}) => {
  const files = new Map();
  const refs = paths.map((p) => {
    const ref = { fileId: `f${++fileSeq}`, path: p, name: path.basename(p) };
    files.set(ref.fileId, ref);
    return ref;
  });
  const scanList = await OR.scanFiles(pool, refs);
  const scans = new Map(scanList.map((s) => [s.fileId, s]));
  const selections = [];
  for (const s of scanList) {
    if (s.error) throw new Error(s.error);
    for (const sh of s.sheets) {
      if (opts.sheetFilter ? !opts.sheetFilter(sh.sheetName) : sh.hidden) continue;
      selections.push({ fileId: s.fileId, sheetName: sh.sheetName, headerRow: (opts.headerRows || {})[sh.sheetName] ?? sh.detectedHeaderRow });
    }
  }
  const options = { ...TY.DEFAULT_IMPORT_OPTIONS, ...(opts.options || {}) };
  const schema = OR.schemaFor(selections, files, scans, options);
  const overrides = opts.overrides ? opts.overrides(schema) : {};
  const outputPath = opts.output || fx(`out-${fileSeq}.parquet`);
  const summary = await OR.runImport(
    pool,
    { files, scans, selections, options, overrides, outputPath, tempRoot: opts.tempRoot },
    { onProgress: opts.onProgress || (() => {}), isCancelled: opts.isCancelled || (() => false) }
  );
  const db = await Database.create(":memory:");
  const conn = await db.connect();
  const lit = (s) => R.DuckDBDialect.stringLiteral(s);
  const types = {};
  (await conn.all(`DESCRIBE SELECT * FROM read_parquet(${lit(outputPath)})`)).forEach(
    (r) => (types[r.column_name] = r.column_type)
  );
  const rows = opts.noRows ? null : await conn.all(`SELECT * FROM read_parquet(${lit(outputPath)})`);
  await conn.close();
  await db.close();
  return { summary, rows, types, schema, outputPath };
};

const s = (v) => (typeof v === "bigint" ? Number(v) : v);
const dateStr = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x));

const section2 = async () => {
  console.log("");
  console.log("Phase 2 - merge scenarios (PRD 7.1):");
  // 1 + 2 + 6: different schema per workbook, header not on row 1, names
  writeXlsx(fx("gl_jan.xlsx"), {
    sheets: [{
      name: "Januari",
      rows: [
        ...KOP_ROWS,
        ["Tanggal", "Akun", "Dokumen Ref ", "Debit"],
        [{ date: 45292 }, "00101", "INV-1", 1000],
        [{ dmy: 45293 }, "01020", "INV-2", 2500],
      ],
    }],
  });
  writeXlsx(fx("gl_feb.xlsx"), {
    sheets: [{
      name: "Februari",
      rows: [
        ["Debit", "Tanggal", "akun", "dokumen ref"],
        [700, { date: 45323 }, "00101", null],
        [300, { date: 45324 }, "02030", "INV-9"],
      ],
    }],
  });
  writeXlsx(fx("gl_mar.xlsx"), {
    sheets: [{ name: "Maret", rows: [["Debit", "Tanggal", "Akun"], [50, { date: 45352 }, "00101"]] }],
  });
  const r1 = await importFiles([fx("gl_jan.xlsx"), fx("gl_feb.xlsx"), fx("gl_mar.xlsx")]);
  const rows = r1.rows;
  const byRow = (sheet, n) => rows.find((r) => r._source_sheet === sheet && s(r._source_row) === n);
  check("all rows present (2 + 2 + 1)", rows.length === 5 && r1.summary.totalRows === 5, rows.length);
  check("header on row 5 found; kop rows skipped", r1.summary.sheets[0].headerRow === 5 && byRow("Januari", 6) != null,
    json(rows.map((r) => [r._source_sheet, r._source_row])) + " " + json(r1.summary.sheets));
  check("Debit / Akun never swapped (column order differs per workbook)",
    s(byRow("Februari", 2).Debit) === 700 && byRow("Februari", 2).Akun === "00101" &&
    s(byRow("Januari", 7).Debit) === 2500 && byRow("Januari", 7).Akun === "01020", json(byRow("Februari", 2)));
  check('"Dokumen Ref " and "dokumen ref" merged; NULL where missing',
    byRow("Januari", 6)["Dokumen Ref"] === "INV-1" && byRow("Februari", 3)["Dokumen Ref"] === "INV-9" &&
    byRow("Februari", 2)["Dokumen Ref"] === null && byRow("Maret", 2)["Dokumen Ref"] === null, Object.keys(rows[0]));
  check("partial column reported (missing in Maret)",
    r1.summary.columns.find((c) => c.name === "Dokumen Ref").missingIn.join() === "gl_mar.xlsx / Maret",
    r1.summary.columns.find((c) => c.name === "Dokumen Ref"));
  check("types: Tanggal DATE, Debit BIGINT, Akun VARCHAR (leading zeros)",
    r1.types.Tanggal === "DATE" && r1.types.Debit === "BIGINT" && r1.types.Akun === "VARCHAR", r1.types);
  check("dates exact (built-in 14 and dd/mm/yyyy)",
    dateStr(byRow("Januari", 6).Tanggal) === "2024-01-01" && dateStr(byRow("Januari", 7).Tanggal) === "2024-01-02");
  check("audit columns", byRow("Maret", 2)._source_file === "gl_mar.xlsx" && r1.types._source_row === "BIGINT");

  // 6b: manual rename merges two different headers
  writeXlsx(fx("docref_a.xlsx"), { sheets: [{ name: "A", rows: [["Doc Ref", "Nilai"], ["X-1", 1]] }] });
  writeXlsx(fx("docref_b.xlsx"), { sheets: [{ name: "B", rows: [["Dokumen Ref", "Nilai"], ["Y-1", 2]] }] });
  const r2 = await importFiles([fx("docref_a.xlsx"), fx("docref_b.xlsx")], {
    overrides: (schema) => ({ [schema.columns.find((c) => c.displayName === "Doc Ref").key]: { outputName: "Dokumen Ref" } }),
  });
  check('rename "Doc Ref" -> "Dokumen Ref" merges both into one column',
    !("Doc Ref" in r2.types) && r2.rows.map((r) => r["Dokumen Ref"]).sort().join() === "X-1,Y-1", r2.types);
  // a rename that would put two columns of one sheet together is refused
  const plan = SH.planColumns(r2.schema, {
    [r2.schema.columns.find((c) => c.displayName === "Nilai").key]: { outputName: "Dokumen Ref" },
  }, TY.DEFAULT_IMPORT_OPTIONS);
  check("rename onto a column of the same sheet is refused", plan.errors.length > 0, plan.errors);

  // 3: type conflict -> VARCHAR, nothing lost
  writeXlsx(fx("nom_a.xlsx"), { sheets: [{ name: "A", rows: [["Nominal"], [1000], [2500]] }] });
  writeXlsx(fx("nom_b.xlsx"), { sheets: [{ name: "B", rows: [["Nominal"], [3000], ["TBD"], [{ error: "#N/A" }]] }] });
  const r3 = await importFiles([fx("nom_a.xlsx"), fx("nom_b.xlsx")]);
  check("Nominal with TBD / #N/A -> VARCHAR, values intact",
    r3.types.Nominal === "VARCHAR" && r3.rows.map((r) => r.Nominal).sort().join() === "#N/A,1000,2500,3000,TBD",
    r3.rows.map((r) => r.Nominal));
  check("reason reported", /error Excel/.test(r3.summary.columns[0].reasons.join()) && /teks/.test(r3.summary.columns[0].reasons.join()),
    r3.summary.columns[0].reasons);

  // 4: leading zero
  writeXlsx(fx("kode.xlsx"), { sheets: [{ name: "K", rows: [["Kode_Akun"], ["00101"], ["01020"]] }] });
  const r4 = await importFiles([fx("kode.xlsx")]);
  check('Kode_Akun stays VARCHAR with "00101" intact', r4.types.Kode_Akun === "VARCHAR" && r4.rows[0].Kode_Akun === "00101" &&
    /nol di depan/.test(r4.summary.columns[0].reasons.join()), r4.summary.columns[0]);

  // 5: dates 1900 / 1904 / timestamps
  writeXlsx(fx("tgl1904.xlsx"), { date1904: true, sheets: [{ name: "Mac", rows: [["Tgl", "Waktu"], [{ date: 43860 }, { datetime: 43860.75 }]] }] });
  writeXlsx(fx("tgl1900.xlsx"), { sheets: [{ name: "Win", rows: [["Tgl", "Waktu"], [{ dmy: 45322 }, { datetime: 45322.5 }]] }] });
  const r5 = await importFiles([fx("tgl1904.xlsx"), fx("tgl1900.xlsx")]);
  const mac = r5.rows.find((r) => r._source_sheet === "Mac");
  const win = r5.rows.find((r) => r._source_sheet === "Win");
  check("1904 and 1900 dates -> DATE, same day", r5.types.Tgl === "DATE" && dateStr(mac.Tgl) === "2024-01-31" && dateStr(win.Tgl) === "2024-01-31",
    [r5.types.Tgl, dateStr(mac.Tgl), dateStr(win.Tgl)]);
  check("date + time -> TIMESTAMP", r5.types.Waktu === "TIMESTAMP" &&
    mac.Waktu.toISOString() === "2024-01-31T18:00:00.000Z" && win.Waktu.toISOString() === "2024-01-31T12:00:00.000Z",
    [r5.types.Waktu, String(mac.Waktu)]);

  // dates formatted in one sheet, plain serial numbers (General format) in another
  writeXlsx(fx("tgl_mix.xlsx"), {
    sheets: [
      { name: "Fmt", rows: [["Posting Date", "Amount"], [{ date: 45657 }, 10]] },
      { name: "Raw", rows: [["Posting Date", "Amount"], [45658, 20], [45322, 30]] },
    ],
  });
  const r5b = await importFiles([fx("tgl_mix.xlsx")]);
  check("date column with plain serials in one sheet -> DATE, serials converted",
    r5b.types["Posting Date"] === "DATE" &&
    r5b.rows.map((r) => dateStr(r["Posting Date"])).sort().join() === "2024-01-31,2024-12-31,2025-01-01" &&
    r5b.types.Amount === "BIGINT", [r5b.types, r5b.rows.map((r) => r["Posting Date"])]);

  // document numbers with one formatted date: stays text, numbers unchanged, reason in the audit
  writeXlsx(fx("nodok.xlsx"), { sheets: [{ name: "S", rows: [["No Dokumen"], [30001], [30002], [45001], [{ date: 45657 }]] }] });
  const r5c = await importFiles([fx("nodok.xlsx")]);
  const auditNo = r5c.summary.columns.find((c) => c.name === "No Dokumen");
  check("document numbers + one date -> VARCHAR, numbers not turned into dates, reason in the audit",
    r5c.types["No Dokumen"] === "VARCHAR" && r5c.rows.map((r) => r["No Dokumen"]).join() === "30001,30002,45001,2024-12-31" &&
    /serial tanggal/.test(auditNo.reasons.join()), [r5c.types, r5c.rows.map((r) => r["No Dokumen"]), auditNo]);

  // 1904 workbook: the preview predicts the type the import produces
  writeXlsx(fx("mac_mix.xlsx"), { date1904: true, sheets: [{ name: "S", rows: [["Tgl"], [{ date: 43860 }], [45657]] }] });
  const r5d = await importFiles([fx("mac_mix.xlsx")]);
  const predicted = r5d.schema.columns.find((c) => c.displayName === "Tgl").predictedType;
  check("1904 workbook: preview type = import type", predicted === r5d.types.Tgl && predicted === "VARCHAR",
    [predicted, r5d.types.Tgl]);

  // NULL vs "" and line breaks / quotes / commas survive the CSV round trip
  writeXlsx(fx("text.xlsx"), {
    sheets: [{ name: "T", rows: [["Teks", "Angka"], [{ str: "" }, 1], [null, 2], ['a,"b"\r\nc', 3], ["__TAD_EXCEL_NULL__", 4]] }],
  });
  const r6 = await importFiles([fx("text.xlsx")], { options: { skipEmptyRows: false } });
  const t = (n) => r6.rows.find((r) => s(r.Angka) === n).Teks;
  check('"" stays "", empty stays NULL, quotes / commas / CRLF intact, NULL token text stays text',
    t(1) === "" && t(2) === null && t(3) === 'a,"b"\r\nc' && t(4) === "__TAD_EXCEL_NULL__", [t(1), t(2), t(3), t(4)]);
  check("empty rows: kept when the option is off", r6.rows.length === 4);
};

const section3 = async () => {
  console.log("");
  console.log("Phase 2 - SQL injection through names / values:");
  const evilSheet = "x'); DROP TABLE t; --";
  const evilCol = 'a"); DROP TABLE t; --';
  const evilFile = fx("o'brien; DROP.xlsx");
  writeXlsx(evilFile, { sheets: [{ name: evilSheet, rows: [[evilCol, "b'c"], ["'); COPY (SELECT 1) TO 'pwned.csv'; --", 1]] }] });
  const r = await importFiles([evilFile], { sheetFilter: () => true });
  check("sheet / column / file names stored as data", r.rows.length === 1 && r.rows[0]._source_sheet === evilSheet &&
    r.rows[0]._source_file === path.basename(evilFile) && evilCol in r.rows[0] && "b'c" in r.rows[0], Object.keys(r.rows[0]));
  check("SQL-looking value is a plain value", r.rows[0][evilCol] === "'); COPY (SELECT 1) TO 'pwned.csv'; --");
  check("no file written by injected SQL", !fs.existsSync("pwned.csv") && !fs.existsSync(path.join(tmp, "pwned.csv")));
};

const section4 = async () => {
  console.log("");
  console.log(`Phase 2 - scale (${QUICK ? "100,000" : "1,000,000"} rows, 4 files x 2 sheets), memory, temp cleanup, cancel:`);
  const total = QUICK ? 100000 : 1000000;
  const per = total / 8;
  const files = [];
  let tGen = Date.now();
  for (let f = 0; f < 4; f++) {
    const p = fx(`big_${f}.xlsx`);
    const sheets = [0, 1].map((k) => ({
      name: `S${k + 1}`,
      dimension: `A1:F${per + 1}`,
      rowCount: per + 1,
      rowGen: (i) =>
        i === 0
          ? (k ? ["Debit", "Tanggal", "Akun", "Keterangan", "Kredit"] : ["Tanggal", "Akun", "Keterangan", "Debit", "Kredit", "Ref"])
          : k
            ? [i * 3, { date: 45292 + (i % 365) }, `A${i % 977}`, `Transaksi ${i % 5003}`, (i % 100) / 4]
            : [{ date: 45292 + (i % 365) }, `A${i % 977}`, `Transaksi ${i % 5003}`, i * 3, (i % 100) / 4, `R${i}`],
    }));
    writeXlsx(p, { sheets });
    files.push(p);
  }
  console.log(`  (fixtures written in ${((Date.now() - tGen) / 1000).toFixed(1)} s)`);
  const tempRoot = fs.mkdtempSync(path.join(tmp, "troot-"));
  let peakRss = 0;
  const rssTimer = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 100);
  const t0 = Date.now();
  let lastProgress = null;
  const big = await importFiles(files, { tempRoot, noRows: true, onProgress: (p) => (lastProgress = p) });
  clearInterval(rssTimer);
  const secs = (Date.now() - t0) / 1000;
  check(`total rows = ${total}`, big.summary.totalRows === total, big.summary.totalRows);
  check("types over all rows: Debit BIGINT, Kredit DOUBLE, Tanggal DATE, Ref VARCHAR",
    big.types.Debit === "BIGINT" && big.types.Kredit === "DOUBLE" && big.types.Tanggal === "DATE" && big.types.Ref === "VARCHAR", big.types);
  check("progress reported", lastProgress && lastProgress.phase === "done" && lastProgress.sheetsDone === 8, lastProgress);
  check("peak RSS of the test process (main + 3 workers + DuckDB) < 1.5 GB",
    peakRss < 1.5 * 1024 ** 3, `${(peakRss / 1024 ** 2).toFixed(0)} MB, ${secs.toFixed(1)} s, output ${(big.summary.outputSizeBytes / 1024 ** 2).toFixed(1)} MB`);
  check("temp folder removed after success", fs.readdirSync(tempRoot).length === 0, fs.readdirSync(tempRoot));
  check("no .partial file left", fs.readdirSync(path.dirname(big.outputPath)).every((n) => !n.includes(".partial-")));

  // open with reltab-duckdb, as Tad does
  const db = await Database.create(":memory:");
  const tn = await RDD.nativeParquetImport(db, big.outputPath);
  const dsc = new R.DbDataSource(new RDD.DuckDBDriver(":memory:", db));
  const q = R.tableQuery(tn);
  const n = await dsc.rowCount(q);
  const page = await dsc.evalQuery(q.filter(R.and().eq(R.col("_source_sheet"), R.constVal("S2"))).sort([["_source_row", true]]), 0, 3);
  check("output opens through reltab-duckdb (rowCount / evalQuery)", n === total && page.rowData.length === 3 &&
    Number(page.rowData[0].Debit) === 3 && page.rowData[0].Ref === null, json(page.rowData[0]));

  // cancel: start again and cancel as soon as the first sheet is done
  const tempRoot2 = fs.mkdtempSync(path.join(tmp, "troot2-"));
  let cancel = false;
  const outCancelled = fx("cancelled.parquet");
  let err = null;
  try {
    await importFiles(files, {
      tempRoot: tempRoot2, noRows: true, output: outCancelled, isCancelled: () => cancel,
      onProgress: (p) => {
        if (!cancel && p.sheetsDone >= 1) {
          cancel = true;
          pool.cancel();
        }
      },
    });
  } catch (e) {
    err = e;
  }
  check("cancel stops the import", err instanceof OR.ImportCancelled, err && err.message);
  check("cancel: temp folder removed, no output written",
    fs.readdirSync(tempRoot2).length === 0 && !fs.existsSync(outCancelled), fs.readdirSync(tempRoot2));
};

const main = async () => {
  try {
    await section1();
    await section2();
    await section3();
    await section4();
    await pool.destroy();
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {
      // Windows may still hold a handle for a moment
    }
  }
  console.log(failures === 0 ? "\nRESULT: PASS" : `\nRESULT: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
