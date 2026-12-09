/**
 * Regression test for the Excel-like features (docs/PRD-excel-like.md):
 *
 *  - Quick copy (tadviewer/src/tableCopy.ts): every row of the view is fetched
 *    again through the regular reltab query path and turned into TSV that
 *    Excel pastes back into the same number of rows and columns, even when
 *    cells contain tabs, line breaks or double quotes.
 *  - Column filters (tadviewer/src/columnFilter.ts): checklist / pasted
 *    values become one IN / NOT IN condition, built with FilterExp only.
 *  - Filter values that look like SQL ("'); DROP TABLE ...") stay constants:
 *    they pass the query validator, match nothing, and DuckDB executes no
 *    extra statement (the table is still there afterwards).
 *
 * Runs against a real in-memory DuckDB through reltab-duckdb, exactly as the
 * Tad main process does.
 *
 * usage (after building packages/reltab and packages/reltab-duckdb):
 *   node tools/muc-security/excel-like-test.js
 */
const path = require("path");
const fs = require("fs");
const os = require("os");

const ROOT = path.join(__dirname, "..", "..");
const R = require(path.join(ROOT, "packages", "reltab", "dist", "reltab.js"));
const RD = require(path.join(ROOT, "packages", "reltab-duckdb", "dist", "reltab-duckdb.js"));
const { Database } = require(require.resolve("duckdb-async", {
  paths: [path.join(ROOT, "packages", "reltab-duckdb")],
}));
const ts = require(require.resolve("typescript", { paths: [ROOT] }));
require(require.resolve("loglevel", { paths: [path.join(ROOT, "packages", "reltab-duckdb")] })).setLevel("warn");

// Load a tadviewer TypeScript module (pure logic, imports only "reltab").
const loadTs = (relPath) => {
  const file = path.join(ROOT, "packages", "tadviewer", "src", relPath);
  const src = fs.readFileSync(file, "utf8");
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
  }).outputText;
  const m = { exports: {} };
  const req = (name) => (name === "reltab" ? R : require(name));
  new Function("module", "exports", "require", out)(m, m.exports, req);
  return m.exports;
};

const TC = loadTs("tableCopy.ts");
let CF = null;
try {
  CF = loadTs("columnFilter.ts");
} catch (e) {
  // column filters not present yet
}

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};

/** Minimal Excel-compatible TSV parser (quoted cells may hold tabs/CRLF). */
const parseTsv = (text) => {
  const rows = [];
  let row = [];
  let cell = "";
  let i = 0;
  let inQuotes = false;
  let cellStart = true;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (cellStart && ch === '"') { inQuotes = true; cellStart = false; i++; continue; }
    if (ch === "\t") { row.push(cell); cell = ""; cellStart = true; i++; continue; }
    if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell); rows.push(row); row = []; cell = ""; cellStart = true; i += 2; continue;
    }
    cell += ch; cellStart = false; i++;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
};

const main = async () => {
  const db = await Database.create(":memory:");
  const conn = await db.connect();
  const driver = new RD.DuckDBDriver(":memory:", db, conn);
  const dsc = new R.DbDataSource(driver);

  const N = 100000;
  await driver.runSqlQuery(`
    CREATE TABLE t_uji AS
    SELECT
      i AS id,
      CASE i % 4 WHEN 0 THEN 'Biaya' WHEN 1 THEN 'Sales' WHEN 2 THEN 'Biaya Sales' ELSE NULL END AS nama_akun,
      'kode ' || lpad(CAST(i % 1000 AS VARCHAR), 4, '0') AS kode,
      CASE WHEN i % 1000 = 7 THEN 'baris' || chr(10) || 'baru' WHEN i % 1000 = 8 THEN 'ada' || chr(9) || 'tab'
           WHEN i % 1000 = 9 THEN 'kutip "ganda"' ELSE 'teks ' || i END AS catatan,
      CAST(i * 1.5 AS DOUBLE) AS jumlah,
      i * 1000 AS besar,
      DATE '2024-01-01' + CAST(i % 365 AS INTEGER) AS tanggal,
      i % 2 = 0 AS genap,
      'kolom9_' || i AS k9,
      'kolom10_' || i AS k10
    FROM range(${N}) t(i)`);

  const base = R.tableQuery("t_uji");
  const schema = await dsc.getSchema(base);

  console.log("Quick copy (tableCopy.ts):");
  const query = base.sort([["id", true]]);
  const columns = schema.columns.map((id) => ({
    id,
    displayName: schema.displayName(id),
    columnType: schema.columnType(id),
  }));
  const rowCount = await dsc.rowCount(query);
  const t0 = Date.now();
  const res = await TC.buildTsvFromQuery({
    dbc: dsc, query, columns, fromRow: 0, rowCount, withHeader: true,
  });
  const ms = Date.now() - t0;
  check("100.000 x 10 copied", res.status === "ok", `${res.status}, ${ms} ms`);
  const rows = parseTsv(res.text);
  check("pasted row count = 1 header + footer row count", rows.length === rowCount + 1,
    `${rows.length - 1} data rows vs ${rowCount}`);
  check("every row has 10 columns", rows.every((r) => r.length === 10),
    String(rows.find((r) => r.length !== 10)));
  check("header uses display names", rows[0].join("|") === columns.map((c) => c.displayName).join("|"));
  check("line break kept inside one cell", rows[8][3] === "baris\nbaru", JSON.stringify(rows[8][3]));
  check("tab kept inside one cell", rows[9][3] === "ada\ttab", JSON.stringify(rows[9][3]));
  check("double quotes kept", rows[10][3] === 'kutip "ganda"', JSON.stringify(rows[10][3]));
  check("numbers copied raw (no thousands separator)", rows[2][4] === "1.5" && rows[N][5] === "99999000",
    `${rows[2][4]} / ${rows[N][5]}`);
  check("NULL copied as empty cell", rows[4][1] === "", JSON.stringify(rows[4][1]));
  check("date copied as YYYY-MM-DD", /^\d{4}-\d{2}-\d{2}$/.test(rows[1][6]), rows[1][6]);
  const part = await TC.buildTsvFromQuery({ dbc: dsc, query, columns: columns.slice(0, 2), fromRow: 500,
    rowCount: 10, withHeader: false });
  const partRows = parseTsv(part.text);
  check("row range copy (rows 500..509, not loaded on screen)",
    partRows.length === 10 && partRows[0][0] === "500" && partRows[9][0] === "509");

  const big = await TC.buildTsvFromQuery({ dbc: dsc, query, columns, fromRow: 0,
    rowCount: TC.EXCEL_MAX_DATA_ROWS + 1, withHeader: true });
  check("more than 1.048.575 rows refused", big.status === "tooBig" && big.reason === "rows");

  // size estimate: 100k rows of ~700 chars => ~70M chars > 64M limit
  await driver.runSqlQuery(`CREATE TABLE t_lebar AS SELECT i AS id, repeat('x', 700) AS isi FROM range(100000) t(i)`);
  const wide = R.tableQuery("t_lebar");
  const wideSchema = await dsc.getSchema(wide);
  const wideRes = await TC.buildTsvFromQuery({ dbc: dsc, query: wide,
    columns: wideSchema.columns.map((id) => ({ id, displayName: id })),
    fromRow: 0, rowCount: 100000, withHeader: true });
  check("text over 64M characters refused before fetching everything",
    wideRes.status === "tooBig" && wideRes.reason === "chars",
    `${wideRes.status} ~${Math.round((wideRes.estimatedChars || 0) / 1e6)}M chars`);

  // ---------- filters ----------
  const countWith = async (fexp) => {
    const q = base.filter(fexp);
    // exactly what the renderer sends to the main process: validate first
    const back = R.deserializeQueryReq(JSON.stringify(q));
    return dsc.rowCount(back);
  };

  console.log("Filters:");
  const inTwo = R.and().chainBinRelExp("IN", R.col("nama_akun"), R.constVal(["Biaya", "Sales"]));
  const nInTwo = await countWith(inTwo);
  check("IN ('Biaya','Sales') = 50.000 rows", nInTwo === 50000, String(nInTwo));
  const orTwo = R.or().eq(R.col("nama_akun"), R.constVal("Biaya")).eq(R.col("nama_akun"), R.constVal("Sales"));
  check("same rows as OR of two EQ", (await countWith(orTwo)) === nInTwo);
  const andTwo = R.and().eq(R.col("nama_akun"), R.constVal("Biaya")).eq(R.col("nama_akun"), R.constVal("Sales"));
  check("AND of two EQ gives 0 rows (why IN is needed)", (await countWith(andTwo)) === 0);

  const payloads = [
    "'); DROP TABLE t_uji; --",
    "Biaya'); DROP TABLE t_uji; SELECT ('",
    "x' OR '1'='1",
    "\\'); DROP TABLE t_uji; --",
  ];
  const injIn = R.and().chainBinRelExp("IN", R.col("nama_akun"), R.constVal(payloads));
  let injCount = -1, injErr = null;
  try { injCount = await countWith(injIn); } catch (e) { injErr = e.message; }
  check("IN with SQL-looking values runs as constants (0 rows)", injCount === 0, injErr || String(injCount));
  const injEq = R.and().eq(R.col("nama_akun"), R.constVal(payloads[0]));
  let injEqCount = -1;
  try { injEqCount = await countWith(injEq); } catch (e) { injErr = e.message; }
  check("EQ with SQL-looking value runs as constant (0 rows)", injEqCount === 0, String(injEqCount));
  const injLike = R.and().contains(R.col("nama_akun"), R.constVal(payloads[1]));
  let injLikeCount = -1;
  try { injLikeCount = await countWith(injLike); } catch (e) { injErr = e.message; }
  check("CONTAINS with SQL-looking value runs as constant (0 rows)", injLikeCount === 0, String(injLikeCount));
  const stillThere = await driver.runSqlQuery("SELECT count(*) AS n FROM t_uji");
  check("table t_uji still exists with all rows (no DROP executed)", Number(stillThere[0].n) === N);
  // Values with quotes, line breaks, tabs, backslashes or SQL text must match
  // themselves exactly (DuckDB string literal: only ' is doubled).
  const odd = [
    'PT "ABC"', "baris\nbaru", "ada\ttab", "C:\\data\\", "it's", "'); DROP TABLE t_aneh; --",
    "\\'); DROP TABLE t_aneh; --",
  ];
  await driver.runSqlQuery("CREATE TABLE t_aneh (v VARCHAR)");
  for (const v of odd) {
    // insert through reltab's own literal function, then compare by value
    await driver.runSqlQuery(`INSERT INTO t_aneh VALUES (${R.DuckDBDialect.stringLiteral(v)})`);
  }
  const aneh = R.tableQuery("t_aneh");
  const stored = (await driver.runSqlQuery("SELECT v FROM t_aneh")).map((r) => r.v);
  check("odd values stored unchanged", JSON.stringify(stored) === JSON.stringify(odd), JSON.stringify(stored));
  for (const v of odd) {
    const q = aneh.filter(R.and().chainBinRelExp("IN", R.col("v"), R.constVal([v])));
    const n = await dsc.rowCount(R.deserializeQueryReq(JSON.stringify(q)));
    const qe = aneh.filter(R.and().eq(R.col("v"), R.constVal(v)));
    const ne = await dsc.rowCount(R.deserializeQueryReq(JSON.stringify(qe)));
    check(`IN / = match exactly ${JSON.stringify(v)}`, n === 1 && ne === 1, `${n}/${ne}`);
  }
  const anehLeft = await driver.runSqlQuery("SELECT count(*) AS n FROM t_aneh");
  check("table t_aneh still exists (no DROP executed)", Number(anehLeft[0].n) === odd.length);
  let nulRejected = false;
  try { R.and().eq(R.col("v"), R.constVal("a\0b")).toSqlWhere(R.DuckDBDialect); } catch (e) { nulRejected = true; }
  check("NUL character in a constant is refused", nulRejected);

  const sql = injIn.toSqlWhere(R.DuckDBDialect);
  check("payload appears only inside quoted literals",
    sql.includes("'''); DROP TABLE t_uji; --'"), sql.slice(0, 120));

  if (CF) {
    console.log("Column filter helpers (columnFilter.ts):");
    const pasted = CF.parsePastedValues("Biaya\r\nSales\r\n\r\n  Biaya Sales  \r\n");
    check("pasted list split on line breaks, spaces kept inside names",
      JSON.stringify(pasted) === JSON.stringify(["Biaya", "Sales", "Biaya Sales"]), JSON.stringify(pasted));
    const semi = CF.parsePastedValues("Biaya; Sales;Biaya Sales");
    check("semicolon accepted as separator",
      JSON.stringify(semi) === JSON.stringify(["Biaya", "Sales", "Biaya Sales"]), JSON.stringify(semi));
    const many = Array.from({ length: 200 }, (_, i) => `Akun Nomor ${i + 1}`).join("\r\n");
    const fe200 = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", CF.parsePastedValues(many), false, false));
    const rel = fe200.opArgs[0];
    check("200 pasted names -> one IN with 200 values",
      fe200.opArgs.length === 1 && rel.op === "IN" && rel.rhs.val.length === 200);
    let ok200 = true;
    try { await countWith(fe200); } catch (e) { ok200 = false; }
    check("IN with 200 values passes validator and runs", ok200);

    const cb = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", ["Biaya", "Sales"], false, false));
    check("checklist Biaya+Sales = sidebar in... filter", (await countWith(cb)) === nInTwo);
    const withNull = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", ["Biaya"], true, false));
    check("(Kosong) + Biaya = 50.000 rows", (await countWith(withNull)) === 50000, String(await countWith(withNull)));
    const onlyNull = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", [], true, false));
    check("only (Kosong) = IS NULL = 25.000 rows", (await countWith(onlyNull)) === 25000);
    const excl = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", ["Biaya"], false, true));
    check("exclude Biaya (NOT IN, keeps NULL rows) = 75.000 rows", (await countWith(excl)) === 75000,
      String(await countWith(excl)));
    // AND between columns, replaces only that column's conditions
    let fe = CF.setColumnFilter(new R.FilterExp(), "nama_akun", CF.valueListFilter("nama_akun", ["Biaya"], false, false));
    fe = CF.setColumnFilter(fe, "jumlah", CF.rangeFilter("jumlah", "between", 0, 1500));
    fe = CF.setColumnFilter(fe, "nama_akun", CF.valueListFilter("nama_akun", ["Sales"], false, false));
    check("column filters combine with AND and replace per column",
      fe.opArgs.length === 3 && (await countWith(fe)) === 250, `${fe.opArgs.length} args, ${await countWith(fe)} rows`);
    check("filter round-trips through .tad serialization",
      JSON.stringify(R.FilterExp.deserialize(JSON.parse(JSON.stringify(fe)))) === JSON.stringify(fe));
    const withNullFe = CF.setColumnFilter(new R.FilterExp(), "nama_akun",
      CF.valueListFilter("nama_akun", ["Biaya"], true, false));
    const back = R.FilterExp.deserialize(JSON.parse(JSON.stringify(withNullFe)));
    check("nested (value OR empty) filter round-trips through .tad",
      back.opArgs[0].expType === "FilterExp" && (await countWith(back)) === 50000);
    const vals = await CF.fetchDistinctValues(dsc, base, "nama_akun", "", 0, 1000);
    check("distinct values with row counts", JSON.stringify(vals) === JSON.stringify([
      { value: "Biaya", count: 25000 }, { value: "Biaya Sales", count: 25000 }, { value: "Sales", count: 25000 }]),
      JSON.stringify(vals));
    const srch = await CF.fetchDistinctValues(dsc, base, "nama_akun", "sAlEs", 0, 1000);
    check("search is case-insensitive contains", srch.map((v) => v.value).join("|") === "Biaya Sales|Sales");
    check("(Kosong) count", (await CF.countEmpty(dsc, base, "nama_akun")) === 25000);
    const quoted = CF.setColumnFilter(new R.FilterExp(), "catatan",
      CF.valueListFilter("catatan", ['kutip "ganda"'], false, false));
    const nQuoted = await countWith(quoted);
    check('value containing a double quote matches (kutip "ganda" = 100 rows)', nQuoted === 100, String(nQuoted));

    await driver.runSqlQuery(`CREATE TABLE t_juta AS SELECT 'Akun ' || i AS akun, i AS n FROM range(1000000) t(i)`);
    const juta = R.tableQuery("t_juta");
    const tj = Date.now();
    const [first, nEmpty] = await Promise.all([
      CF.fetchDistinctValues(dsc, juta, "akun", "", 0, 250),
      CF.countEmpty(dsc, juta, "akun"),
    ]);
    const tjMs = Date.now() - tj;
    check("1 juta nilai unik: first page of the value list < 2 s", first.length === 250 && nEmpty === 0 && tjMs < 2000,
      `${tjMs} ms`);

    const cleared = CF.setColumnFilter(fe, "nama_akun", null);
    check("clear column filter removes only that column", cleared.opArgs.length === 2 &&
      cleared.opArgs.every((a) => CF.subExpColumn(a) === "jumlah"));
  }

  console.log("Column type overrides (columnTypes.ts):");
  {
    const CT = loadTs("columnTypes.ts");
    await driver.runSqlQuery(`
      CREATE TABLE t_gl AS SELECT * FROM (VALUES
        (1010118000, 'Petty Cash', '12', '2024-01-05'),
        (1010118000, 'Petty Cash', 'abc', 'bukan tanggal'),
        (2010110000, 'A/P Trade', '7.5', '2024-02-29'),
        (NULL, 'Kosong', NULL, NULL)
      ) v(gl, nama, angka_teks, tgl_teks)`);
    const raw = R.tableQuery("t_gl");
    const rawSchema = await dsc.getSchema(raw);
    const qcols = rawSchema.columns.slice();
    check("GL account is read as a number by DuckDB", R.colIsNumeric(rawSchema.columnType("gl")),
      rawSchema.columnType("gl").sqlTypeName);

    const types = CT.sanitizeColumnTypes(
      { gl: "VARCHAR", angka_teks: "DECIMAL", tgl_teks: "DATE", nama: "DROP TABLE t_gl", nope: "VARCHAR" },
      qcols);
    check("sanitize keeps only known types of existing columns",
      JSON.stringify(types) === JSON.stringify({ gl: "VARCHAR", angka_teks: "DECIMAL", tgl_teks: "DATE" }),
      JSON.stringify(types));
    // NOMINAL entries: docs/PRD-produktivitas-konsultan.md F5
    check("type names offered: INTEGER DECIMAL NOMINAL x2 CHAR VARCHAR TEXT DATE TIME DATETIME",
      CT.COLUMN_TYPE_CHOICES.map((c) => c.name).join(" | ") ===
        "INTEGER | DECIMAL | NOMINAL (1.234.567,89) | NOMINAL (1,234,567.89) | CHAR | VARCHAR | TEXT | DATE | TIME | DATETIME",
      CT.COLUMN_TYPE_CHOICES.map((c) => c.name).join(" | "));
    check("older saved names still load (BIGINT -> INTEGER, DOUBLE -> DECIMAL)",
      JSON.stringify(CT.sanitizeColumnTypes({ gl: "BIGINT", angka_teks: "DOUBLE" }, qcols)) ===
      JSON.stringify({ gl: "INTEGER", angka_teks: "DECIMAL" }));

    // INTEGER / TIME / DATETIME / CHAR / TEXT on text columns
    await driver.runSqlQuery(`
      CREATE TABLE t_waktu AS SELECT * FROM (VALUES
        ('9876543210', '13:45:00', '2024-03-01 08:30:00', 'a', 'b'),
        ('12x', 'bukan jam', 'bukan', 'c', 'd')
      ) v(nomor, jam, waktu, c1, c2)`);
    const rawW = R.tableQuery("t_waktu");
    const schemaW = await dsc.getSchema(rawW);
    const typesW = { nomor: "INTEGER", jam: "TIME", waktu: "DATETIME", c1: "CHAR", c2: "TEXT" };
    const qW = R.deserializeQueryReq(JSON.stringify({
      query: CT.applyColumnTypes(rawW, schemaW.columns.slice(), schemaW, typesW) })).query;
    const sW = await dsc.getSchema(qW);
    check("INTEGER/TIME/DATETIME/CHAR/TEXT give BIGINT-as-INTEGER, TIME, TIMESTAMP, VARCHAR, VARCHAR",
      R.colIsNumeric(sW.columnType("nomor")) && sW.columnType("jam").sqlTypeName === "TIME" &&
      sW.columnType("waktu").sqlTypeName === "TIMESTAMP" && sW.columnType("c1").kind === "string" &&
      sW.columnType("c2").kind === "string",
      ["nomor", "jam", "waktu", "c1", "c2"].map((c) => sW.columnType(c).sqlTypeName).join(","));
    const rW = (await dsc.evalQuery(qW.sort([["c1", true]]))).rowData;
    check("INTEGER keeps 10-digit numbers (no 32-bit overflow)", String(rW[0].nomor) === "9876543210",
      String(rW[0].nomor));
    check("bad INTEGER / TIME / DATETIME values become empty",
      rW[1].nomor === null && rW[1].jam === null && rW[1].waktu === null,
      JSON.stringify(rW[1]));
    check("TIME and DATETIME values read", rW[0].jam != null && rW[0].waktu != null,
      JSON.stringify([rW[0].jam, rW[0].waktu]));

    // Excel serial day numbers (text or number) -> DATE / DATETIME
    await driver.runSqlQuery(`
      CREATE TABLE t_serial AS SELECT * FROM (VALUES
        (1, '45657', 45657, '45657.5'), (2, '2025-01-01', 45658, '2025-01-01 08:00:00'),
        (3, '20240131', 60, 'bukan'), (4, 'abc', NULL, NULL)
      ) v(id, tgl_teks, tgl_angka, waktu)`);
    const rawS = R.tableQuery("t_serial");
    const schemaS = await dsc.getSchema(rawS);
    const qS = R.deserializeQueryReq(JSON.stringify({ query: CT.applyColumnTypes(rawS, schemaS.columns.slice(), schemaS,
      { tgl_teks: "DATE", tgl_angka: "DATE", waktu: "DATETIME" }) })).query;
    const rS = (await dsc.evalQuery(qS.sort([["id", true]]))).rowData;
    const ds = (v) => (v instanceof Date ? v.toISOString().slice(0, 19) : v);
    check("DATE / DATETIME read Excel serials (text and number), ISO dates still read",
      JSON.stringify(rS.map((r) => [ds(r.tgl_teks), ds(r.tgl_angka), ds(r.waktu)])) === JSON.stringify([
        ["2024-12-31T00:00:00", "2024-12-31T00:00:00", "2024-12-31T12:00:00"],
        ["2025-01-01T00:00:00", "2025-01-01T00:00:00", "2025-01-01T08:00:00"],
        [null, null, null],
        [null, null, null],
      ]), JSON.stringify(rS.map((r) => [ds(r.tgl_teks), ds(r.tgl_angka), ds(r.waktu)])));

    // only serials 18264..73415 (1950..2100) are dates: '2024', 2024, '61', 100000 stay empty
    await driver.runSqlQuery(`
      CREATE TABLE t_serial2 AS SELECT * FROM (VALUES
        (1, '45657', 45657), (2, '2024', 2024), (3, '61', 61), (4, '100000', 100000), (5, '18263', 73416)
      ) v(id, teks, angka)`);
    const rawS2 = R.tableQuery("t_serial2");
    const schemaS2 = await dsc.getSchema(rawS2);
    const qS2 = R.deserializeQueryReq(JSON.stringify({ query: CT.applyColumnTypes(rawS2, schemaS2.columns.slice(), schemaS2,
      { teks: "DATE", angka: "DATETIME" }) })).query;
    const rS2 = (await dsc.evalQuery(qS2.sort([["id", true]]))).rowData;
    check("DATE / DATETIME: numbers outside the serial range become empty",
      JSON.stringify(rS2.map((r) => [ds(r.teks), ds(r.angka)])) === JSON.stringify([
        ["2024-12-31T00:00:00", "2024-12-31T00:00:00"], [null, null], [null, null], [null, null], [null, null],
      ]), JSON.stringify(rS2.map((r) => [ds(r.teks), ds(r.angka)])));
    const pvS = await CT.previewConversion(dsc, rawS2, schemaS2, "teks", CT.columnTypeChoice("DATE"));
    check("conversion preview counts '2024' and other out-of-range numbers as failed (H47)",
      pvS.nonEmpty === 5 && pvS.failed === 4 && pvS.failedSamples.includes("2024"), JSON.stringify(pvS));

    const q = CT.applyColumnTypes(raw, qcols, rawSchema, types);
    // goes through the same serialize -> validate -> deserialize path as IPC
    const q2 = R.deserializeQueryReq(JSON.stringify({ query: q })).query;
    const sql = await dsc.getSqlForQuery(q2);
    check("cast uses TRY_CAST, no other SQL text", /TRY_CAST\(/.test(sql) && !/DROP/i.test(sql));
    const s2 = await dsc.getSchema(q2);
    check("column order and names unchanged", JSON.stringify(s2.columns) === JSON.stringify(qcols),
      JSON.stringify(s2.columns));
    check("gl is now text, angka_teks a number, tgl_teks a date",
      s2.columnType("gl").kind === "string" && R.colIsNumeric(s2.columnType("angka_teks")) &&
      s2.columnType("tgl_teks").sqlTypeName === "DATE",
      ["gl", "angka_teks", "tgl_teks"].map((c) => s2.columnType(c).sqlTypeName).join(","));
    const res = await dsc.evalQuery(q2.sort([["nama", true], ["angka_teks", true]]));
    const rows = res.rowData;
    const glVals = rows.map((r) => r.gl);
    check("number -> text keeps the digits (no .0, no separators)",
      glVals.includes("1010118000") && glVals.includes("2010110000"), JSON.stringify(glVals));
    check("values that cannot be converted become empty, not an error",
      rows.some((r) => r.angka_teks === null && r.nama === "Petty Cash") &&
      rows.some((r) => r.tgl_teks === null && r.nama === "Petty Cash"),
      JSON.stringify(rows.map((r) => [r.angka_teks, r.tgl_teks])));
    check("text -> number converts '7.5'", rows.some((r) => r.angka_teks === 7.5));

    // header filter on the converted column: checklist values are strings
    const fe = CF.setColumnFilter(new R.FilterExp(), "gl", CF.valueListFilter("gl", ["1010118000"], false, false));
    const nGl = await dsc.rowCount(q2.filter(fe));
    check("value-list filter on converted GL column (IN '1010118000') = 2 rows", nGl === 2, String(nGl));
    const distinct = await CF.fetchDistinctValues(dsc, q2, "gl", "", 0, 250);
    check("value list for converted GL column", distinct.length === 2, JSON.stringify(distinct));
    // regression: text search / contains / begins on a column converted from a
    // number used to test the original BIGINT column (DuckDB Binder Error)
    let searchRes = null, searchErr = "";
    try { searchRes = await CF.fetchDistinctValues(dsc, q2, "gl", "2010", 0, 250); } catch (e) { searchErr = String(e).slice(0, 160); }
    check("search in value list of converted GL column ('2010')",
      !!searchRes && searchRes.length === 1 && searchRes[0].value === "2010110000", searchErr || JSON.stringify(searchRes));
    const textOps = [["CONTAINS", "0118", 2], ["BEGINS", "201", 1], ["EQ", "1010118000", 2]];
    for (const [op, v, want] of textOps) {
      let n = -1, err = "";
      try { n = await dsc.rowCount(q2.filter(new R.FilterExp("AND", [new R.BinRelExp(op, R.col("gl"), R.constVal(v))]))); }
      catch (e) { err = String(e).slice(0, 160); }
      check(`${op} '${v}' on converted GL column = ${want} rows`, n === want, err || String(n));
    }
    const numFilter = await dsc.rowCount(q2.filter(new R.FilterExp("AND", [new R.BinRelExp("GT", R.col("angka_teks"), R.constVal(10))])));
    check("number filter on text column converted to DECIMAL (> 10) = 1 row", numFilter === 1, String(numFilter));

    // no-op when nothing is overridden
    check("no overrides -> query unchanged", CT.applyColumnTypes(raw, qcols, rawSchema, {}) === raw);

    // dropping settings that depended on the old type
    const fe2 = new R.FilterExp("AND", [
      new R.BinRelExp("GE", R.col("gl"), R.constVal(5)),
      new R.BinRelExp("EQ", R.col("nama"), R.constVal("Petty Cash")),
    ]);
    const dropped = CT.dropTypeDependentSettings(fe2, { gl: "sum", nama: "uniq" }, "gl");
    check("changing a type removes that column's filter and aggregate only",
      dropped.filterExp.opArgs.length === 1 && dropped.aggMap.gl === undefined && dropped.aggMap.nama === "uniq");

    // .tad round trip keeps columnTypes as plain data
    const saved = JSON.parse(JSON.stringify({ columnTypes: types }));
    check(".tad round trip keeps column types",
      JSON.stringify(CT.sanitizeColumnTypes(saved.columnTypes, qcols)) === JSON.stringify(types));

    // validator: a crafted cast type or flag in a .tad / IPC request is refused
    const evilType = JSON.parse(JSON.stringify({ query: q }));
    evilType.query._rep.from.from.colExp.asType.sqlTypeName = "VARCHAR) FROM t_gl; DROP TABLE t_gl; --";
    let rejType = false;
    try { R.deserializeQueryReq(JSON.stringify(evilType)); } catch (e) { rejType = /Rejected query/.test(String(e)); }
    check("crafted CAST type name is rejected", rejType);
    const evilFlag = JSON.parse(JSON.stringify({ query: q }));
    evilFlag.query._rep.from.from.colExp.safe = "TRY_CAST";
    // the reviver keeps only safe === true, so anything else becomes a plain CAST
    const flagQ = R.deserializeQueryReq(JSON.stringify(evilFlag)).query;
    const flagCast = flagQ._rep.from.from.colExp;
    check("non-boolean safe flag is dropped (plain CAST)", flagCast.safe === undefined, JSON.stringify(flagCast.safe));
    const glLeft = await driver.runSqlQuery("SELECT count(*) AS n FROM t_gl");
    check("table t_gl still exists (no DROP executed)", Number(glLeft[0].n) === 4);
  }

  console.log("Column histograms (regression):");
  check("parsePercentage: number from newer DuckDB", RD.parsePercentage(25) === 0.25);
  check("parsePercentage: '25.0%' string from older DuckDB", RD.parsePercentage("25.0%") === 0.25);
  check("parsePercentage: missing value", RD.parsePercentage(null) === null && RD.parsePercentage(undefined) === null);
  let statsMap = null;
  let statsErr = "";
  try {
    statsMap = await dsc.getColumnStatsMap(base);
  } catch (e) {
    statsErr = String(e);
  }
  const jumlahStats = statsMap && statsMap["jumlah"];
  check("column stats for numeric columns", !!jumlahStats && jumlahStats.min === 0 &&
    jumlahStats.max === (N - 1) * 1.5 && jumlahStats.pctNull === 0, statsErr || JSON.stringify(jumlahStats));
  check("no stats for text columns", !!statsMap && statsMap["nama_akun"] === undefined);
  let histoMap = null;
  if (statsMap) {
    histoMap = await R.getColumnHistogramMap(dsc, base, schema, statsMap);
  }
  const histo = histoMap && histoMap["jumlah"];
  const histoTotal = histo ? histo.binData.reduce((s, b) => s + Number(b), 0) : -1;
  check("histogram built for numeric columns, bins add up to all rows", histoTotal === N,
    histoMap ? Object.keys(histoMap).join(",") + " total=" + histoTotal : "no histoMap");

  console.log("Bugfix PRD - query engine (BUG-03/04/08/09/11/18):");
  {
    const AT = require(path.join(ROOT, "packages", "aggtree", "dist", "aggtree.js"));
    const CT = loadTs("columnTypes.ts");
    // BUG-04: extend / sort / pivot / histogram after TRY_CAST
    await driver.runSqlQuery(`
      CREATE TABLE t_cast AS SELECT * FROM (VALUES
        ('12', 'a'), ('abc', 'b'), ('3', 'c'), ('100', 'd'), (NULL, 'e')
      ) v(nilai, nama)`);
    const rawC = R.tableQuery("t_cast");
    const rawCS = await dsc.getSchema(rawC);
    for (const tname of ["INTEGER", "DECIMAL"]) {
      const qc = R.deserializeQueryReq(JSON.stringify({
        query: CT.applyColumnTypes(rawC, rawCS.columns.slice(), rawCS, { nilai: tname }) })).query;
      const sc = await dsc.getSchema(qc);
      let err = "", sorted = null;
      try { sorted = (await dsc.evalQuery(qc.sort([["nilai", true]]))).rowData.map((r) => r.nilai); }
      catch (e) { err = String(e).slice(0, 160); }
      check(`${tname}: ORDER BY sorts the converted numbers (3, 12, 100)`,
        !!sorted && Number(sorted[0]) === 3 && Number(sorted[1]) === 12 && Number(sorted[2]) === 100,
        err || JSON.stringify(sorted && sorted.map(String)));
      let hErr = "", hm = null;
      try {
        const st = await dsc.getColumnStatsMap(qc);
        hm = await R.getColumnHistogramMap(dsc, qc, sc, st);
      } catch (e) { hErr = String(e).slice(0, 160); }
      const ht = hm && hm.nilai ? hm.nilai.binData.reduce((s, b) => s + Number(b), 0) : -1;
      check(`${tname}: histogram on a converted text column (no Conversion Error)`, ht === 3,
        hErr || `total=${ht}`);
      let pErr = "", prow = null;
      try {
        const bs = await AT.getBaseSchema(dsc, qc, true);
        const tree = AT.vpivot(dsc, qc, bs, ["nilai"], "nama", true, [["nilai", true]], null, true);
        const open = new AT.PathTree().open(["12"]);
        prow = (await dsc.evalQuery(tree.getSortedTreeQuery(open))).rowData;
      } catch (e) { pErr = String(e).slice(0, 200); }
      check(`${tname}: pivot on the converted column, node '12' opened`,
        !!prow && prow.some((r) => r._pivot === "a" && r._depth === 2),
        pErr || JSON.stringify(prow && prow.map((r) => [r._pivot, r._depth])));
    }
    const qcV = R.deserializeQueryReq(JSON.stringify({
      query: CT.applyColumnTypes(rawC, rawCS.columns.slice(), rawCS, { nilai: "INTEGER" })
        .extend("dua_kali", R.cast(R.col("nilai"), R.DuckDBDialect.columnTypes["DOUBLE"]))
        .sort([["dua_kali", false]]) })).query;
    check("validator accepts extend + sort after CastExp", !!qcV);

    // BUG-03: IN [] never reaches DuckDB as "IN ()"
    const emptyIn = new R.FilterExp("AND", [new R.BinRelExp("IN", R.col("nama"), R.constVal([]))]);
    const emptyNotIn = new R.FilterExp("AND", [new R.BinRelExp("NOTIN", R.col("nama"), R.constVal([]))]);
    let nIn = -1, nNotIn = -1, inErr = "";
    try {
      nIn = await dsc.rowCount(rawC.filter(emptyIn));
      nNotIn = await dsc.rowCount(rawC.filter(emptyNotIn));
    } catch (e) { inErr = String(e).slice(0, 160); }
    check("IN [] matches nothing, NOT IN [] matches everything", nIn === 0 && nNotIn === 5,
      inErr || `${nIn} / ${nNotIn}`);

    // BUG-08: LIKE wildcards in search text are literal
    await driver.runSqlQuery(`
      CREATE TABLE t_like AS SELECT * FROM (VALUES
        ('100% asli'), ('1000 asli'), ('A_B'), ('AXB'), ('C:\\test')
      ) v(s)`);
    const likeQ = R.tableQuery("t_like");
    const likeCount = async (op, v) => dsc.rowCount(likeQ.filter(
      new R.FilterExp("AND", [new R.BinRelExp(op, R.col("s"), R.constVal(v))])));
    check("CONTAINS '100%' = 1 row", (await likeCount("CONTAINS", "100%")) === 1);
    check("CONTAINS 'A_B' = 1 row (not AXB)", (await likeCount("CONTAINS", "A_B")) === 1);
    check("CONTAINS 'C:\\' = 1 row (backslash)", (await likeCount("CONTAINS", "C:\\")) === 1);
    check("BEGINS '10' = 2 rows, ENDS '_B' = 1 row",
      (await likeCount("BEGINS", "10")) === 2 && (await likeCount("ENDS", "_B")) === 1);
    check("NOTCONTAINS '%' = 4 rows", (await likeCount("NOTCONTAINS", "%")) === 4);

    // BUG-09: limit 0 is kept
    const lim0 = await dsc.evalQuery(likeQ, 0, 0);
    check("evalQuery(q, 0, 0) returns 0 rows", lim0.rowData.length === 0, String(lim0.rowData.length));

    // BUG-18: histogram column names, DECIMAL(18,2), all-NULL column
    await driver.runSqlQuery(`
      CREATE TABLE t_hist AS SELECT
        i AS "column", i * 2 AS bin, i * 3 AS "binCount",
        CAST(i * 1.25 AS DECIMAL(18,2)) AS uang,
        CAST(NULL AS DOUBLE) AS kosong
      FROM range(50) t(i)`);
    const hq = R.tableQuery("t_hist");
    const hs = await dsc.getSchema(hq);
    let hst = null, hmap = null, hmErr = "";
    try {
      hst = await dsc.getColumnStatsMap(hq);
      hmap = await R.getColumnHistogramMap(dsc, hq, hs, hst);
    } catch (e) { hmErr = String(e).slice(0, 200); }
    const tot = (c) => (hmap && hmap[c] ? hmap[c].binData.reduce((s, b) => s + Number(b), 0) : -1);
    check("histograms for columns named column / bin / binCount",
      tot("column") === 50 && tot("bin") === 50 && tot("binCount") === 50,
      hmErr || ["column", "bin", "binCount"].map(tot).join(","));
    check("DECIMAL(18,2) column gets stats and a histogram",
      !!hst && !!hst.uang && tot("uang") === 50, hmErr || JSON.stringify(hst && hst.uang));
    check("all-NULL column: no histogram, no error", !!hmap && hmap.kosong === undefined);
    check("DECIMAL(18, 2) with a space is recognised",
      R.ensureDialectColumnType(R.DuckDBDialect, "DECIMAL(18, 2)") === R.DuckDBDialect.columnTypes["DECIMAL"]);

    // BUG-18: order.csv -> safe table name
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tadtest-"));
    const orderCsv = path.join(tmpDir, "order.csv");
    fs.writeFileSync(orderCsv, "a,b\n1,x\n2,y\n");
    let tn = "", tnErr = "", tnRows = -1;
    try {
      tn = await RD.nativeCSVImport(db, orderCsv);
      tnRows = await dsc.rowCount(R.tableQuery(tn));
    } catch (e) { tnErr = String(e).slice(0, 160); }
    check("order.csv imports as a safe table name", tn !== "order" && R.isSafeTableName(tn) && tnRows === 2,
      tnErr || `${tn} rows=${tnRows}`);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* Windows may still hold the file */ }

    // BUG-18: pivot path encoding round trip
    const p = ["A#B#C", "50%100%", "x"];
    check("encodePath/decodePath round trip with several # and %",
      JSON.stringify(AT.decodePath(AT.encodePath(p))) === JSON.stringify(p),
      JSON.stringify(AT.decodePath(AT.encodePath(p))));

    // BUG-11: data file names
    const RFS = require(path.join(ROOT, "packages", "reltab-fs", "dist", "reltab-fs.js"));
    check("laporan.2025.csv / LAPORAN.2025.CSV.GZ / DATA.PARQUET listed, notes.txt not",
      RFS.isDataFileName("laporan.2025.csv") && RFS.isDataFileName("LAPORAN.2025.CSV.GZ") &&
      RFS.isDataFileName("DATA.PARQUET") && !RFS.isDataFileName("notes.txt") && !RFS.isDataFileName(".csv"));
    const fsDrv = new RFS.FSDriver(driver, os.tmpdir(), true, false);
    let trav = false;
    try { fsDrv.getTargetPath({ sourceId: fsDrv.sourceId, path: ["..", "..", "Windows"] }); } catch (e) { trav = true; }
    let travAbs = false;
    try { fsDrv.getTargetPath({ sourceId: fsDrv.sourceId, path: ["C:\\Windows"] }); } catch (e) { travAbs = true; }
    check("FSDriver.getTargetPath refuses .. and absolute components", trav && travAbs);
    check("FSDriver.getTargetPath allows a child file",
      fsDrv.getTargetPath({ sourceId: fsDrv.sourceId, path: ["a.csv"] }) === path.join(path.resolve(os.tmpdir()), "a.csv"));
  }

  console.log("Bugfix PRD - filters (BUG-03/06/07/15):");
  {
    // BUG-06
    const pn = CF.parseNumber;
    const cases = [["1,234.5", 1234.5], ["1.234,5", 1234.5], ["1.000.000", 1000000], ["1,000,000", 1000000],
      ["-12,5", -12.5], ["-42,5", -42.5], ["12.5", 12.5], ["1.234", 1.234], [" 1 234 ", 1234], ["abc", null],
      ["1,2.3", null], ["1.2.3", null], ["", null], ["-", null]];
    const bad = cases.filter(([s, want]) => pn(s) !== want);
    check("parseNumber: English / Indonesian separators, invalid patterns refused", bad.length === 0,
      bad.map(([s]) => `${s} -> ${pn(s)}`).join("; "));

    // BUG-07
    check("shiftDate refuses 2024-02-30 (no jump into March)", CF.shiftDate("2024-02-30", 1) === null);
    check("shiftDate 2024-02-28 + 1 = 2024-02-29", CF.shiftDate("2024-02-28", 1) === "2024-02-29");
    check("isValidDateStr", CF.isValidDateStr("2024-02-29") && !CF.isValidDateStr("2023-02-29") &&
      !CF.isValidDateStr("2024-13-01"));
    const eqText = [new R.BinRelExp("EQ", R.col("nama"), R.constVal("Biaya"))];
    check("text column with sidebar = 'Biaya' -> 'other' (popup warns)",
      CF.decodeColumnFilter(eqText, "text").kind === "other");
    const eqDate = [new R.BinRelExp("EQ", R.col("tgl"), R.constVal("2024-01-15"))];
    const leDate = [new R.BinRelExp("LE", R.col("tgl"), R.constVal("2024-01-31"))];
    check("date column with = / <= from the sidebar -> 'other'",
      CF.decodeColumnFilter(eqDate, "date").kind === "other" && CF.decodeColumnFilter(leDate, "date").kind === "other");
    const dr = CF.decodeColumnFilter([new R.BinRelExp("LT", R.col("tgl"), R.constVal("2024-02-01")),
      new R.BinRelExp("GE", R.col("tgl"), R.constVal("2024-01-01"))], "date");
    check("date range in reverse order (LT, GE) decoded", dr.kind === "dateRange" && dr.from === "2024-01-01" &&
      dr.to === "2024-01-31", JSON.stringify(dr));
    const btw = CF.decodeColumnFilter([new R.BinRelExp("LE", R.col("n"), R.constVal(10)),
      new R.BinRelExp("GE", R.col("n"), R.constVal(1))], "number");
    check("between in reverse order (LE, GE) decoded", btw.kind === "range" && btw.op === "between" &&
      btw.v1 === 1 && btw.v2 === 10, JSON.stringify(btw));
    const orRev = CF.decodeColumnFilter([new R.FilterExp("OR", [new R.UnaryRelExp("ISNULL", R.col("nama")),
      new R.BinRelExp("IN", R.col("nama"), R.constVal(["a"]))])], "text");
    check("(IS NULL OR IN) in reverse order decoded", orRev.kind === "values" && orRev.mode === "only" &&
      orRev.empty === true, JSON.stringify(orRev));
    check("number column: GT 5 still a range", CF.decodeColumnFilter(
      [new R.BinRelExp("GT", R.col("n"), R.constVal(5))], "number").kind === "range");
    check("TIME ('other') column: only empty / not empty",
      CF.decodeColumnFilter([new R.UnaryRelExp("ISNULL", R.col("j"))], "other").kind === "null" &&
      CF.decodeColumnFilter([new R.BinRelExp("EQ", R.col("j"), R.constVal("10:00:00"))], "other").kind === "other");
    check("invalid date 2024-02-30 is not decoded as a date range",
      CF.decodeColumnFilter([new R.BinRelExp("GE", R.col("tgl"), R.constVal("2024-02-30"))], "date").kind === "other");
    check("dateRangeFilter ignores an invalid 'to' date",
      CF.dateRangeFilter("tgl", "2024-01-01", "2024-02-30").length === 1);

    // BUG-15
    const pasted = CF.parsePastedValues("\"Baris 1\r\nBaris 2\"\r\nNormal");
    check("paste: quoted Excel cell with a line break stays one value",
      JSON.stringify(pasted) === JSON.stringify(["Baris 1\nBaris 2", "Normal"]), JSON.stringify(pasted));
    check("paste: \"\" inside quotes, ; on one line, plain lines",
      JSON.stringify(CF.parsePastedValues('"a ""b"""\r\nc')) === JSON.stringify(['a "b"', "c"]) &&
      JSON.stringify(CF.parsePastedValues("x;y; z")) === JSON.stringify(["x", "y", "z"]) &&
      JSON.stringify(CF.parsePastedValues("p\nq\n\nq")) === JSON.stringify(["p", "q"]));
    check("paste: an unmatched quote is kept as text", JSON.stringify(CF.parsePastedValues('"abc\ndef')) ===
      JSON.stringify(['"abc', "def"]));
    await driver.runSqlQuery(`CREATE TABLE t_cnt AS SELECT * FROM (VALUES ('a'), ('a'), ('b')) v("_tadValCount")`);
    let cnt = null, cntErr = "";
    try { cnt = await CF.fetchDistinctValues(dsc, R.tableQuery("t_cnt"), "_tadValCount", "", 0, 10); }
    catch (e) { cntErr = String(e).slice(0, 160); }
    check("value list of a column named _tadValCount", !!cnt && cnt.length === 2 && cnt[0].count === 2,
      cntErr || JSON.stringify(cnt));
    check("filter summary uses DuckDB literals", CF.describeSubExps(
      [new R.BinRelExp("EQ", R.col("s"), R.constVal('a\\b"c'))]).includes("'a\\b\"c'"),
      CF.describeSubExps([new R.BinRelExp("EQ", R.col("s"), R.constVal('a\\b"c'))]));

    // BUG-04: temp column prefix never collides
    const CT = loadTs("columnTypes.ts");
    await driver.runSqlQuery(`CREATE TABLE t_tmpcol AS SELECT '1' AS "_tadtype_0", '2' AS b`);
    const tq = R.tableQuery("t_tmpcol");
    const ts0 = await dsc.getSchema(tq);
    let tr = null, trErr = "";
    try {
      const q = R.deserializeQueryReq(JSON.stringify({ query: CT.applyColumnTypes(tq, ts0.columns.slice(), ts0,
        { b: "INTEGER", _tadtype_0: "INTEGER" }) })).query;
      tr = (await dsc.evalQuery(q)).rowData[0];
    } catch (e) { trErr = String(e).slice(0, 160); }
    check("type override on a table that has a column named _tadtype_0",
      !!tr && Number(tr.b) === 2 && Number(tr._tadtype_0) === 1,
      trErr || JSON.stringify(tr, (k, v) => (typeof v === "bigint" ? String(v) : v)));
  }

  // ---- BUG-10/12/13: grid links, .tad hyperlinks, Quick Copy cell text ----
  console.log("");
  console.log("Bugfix PRD - grid / format / copy (BUG-10/12/13):");
  {
    // loader that also resolves relative tadviewer imports and aggtree
    const cache = {};
    const AG = require(path.join(ROOT, "packages", "aggtree", "dist", "aggtree.js"));
    const resolveFrom = (name) =>
      require(require.resolve(name, { paths: [path.join(ROOT, "packages", "tadviewer")] }));
    const loadDeep = (relPath) => {
      if (cache[relPath]) return cache[relPath].exports;
      const file = path.join(ROOT, "packages", "tadviewer", "src", relPath);
      const out = ts.transpileModule(fs.readFileSync(file, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
      }).outputText;
      const m = { exports: {} };
      cache[relPath] = m;
      const req = (name) => {
        if (name === "reltab") return R;
        if (name === "aggtree") return AG;
        if (name.startsWith("./")) return loadDeep(name.slice(2) + ".ts");
        return resolveFrom(name);
      };
      new Function("module", "exports", "require", out)(m, m.exports, req);
      return m.exports;
    };

    let TFO = null, tfoErr = "";
    try { TFO = loadDeep("TextFormatOptions.ts"); } catch (e) { tfoErr = String(e).slice(0, 200); }
    if (!TFO) {
      check("load TextFormatOptions.ts", false, tfoErr);
    } else {
      const fmt = new TFO.TextFormatOptions({ urlsAsHyperlinks: true }).getFormatter();
      const html = fmt("https://example.com/a?b=1&c=2");
      check("hyperlink cell has no inline onclick (CSP)", !/onclick/i.test(html) && /class="tad-cell-link"/.test(html), html);
      check("hyperlink href is HTML-encoded", html.includes("&#x26;") || html.includes("&amp;"), html);
      const bad = fmt("https://x.com/<img src=x onerror=alert(1)>");
      check("markup in a URL-like cell is never a link", !/<a /.test(bad) && !/<img/.test(bad), bad);
      const src = fs.readFileSync(path.join(ROOT, "packages", "tadviewer", "src", "TextFormatOptions.ts"), "utf8");
      check("no window.tadLinkNOP left in TextFormatOptions.ts", !src.includes("tadLinkNOP"));
    }

    let VP = null, vpErr = "";
    try { VP = loadDeep("ViewParams.ts"); } catch (e) { vpErr = String(e).slice(0, 200); }
    if (!VP) {
      check("load ViewParams.ts", false, vpErr);
    } else {
      const saved = {
        displayColumns: ["u"], vpivots: [], sortKey: [], aggMap: {},
        openPaths: { _rep: {} },
        defaultFormats: { string: { type: "TextFormatOptions", urlsAsHyperlinks: true } },
        columnFormats: { u: { type: "TextFormatOptions", urlsAsHyperlinks: true } },
      };
      let vp = null, err = "";
      try { vp = VP.ViewParams.deserialize(saved); } catch (e) { err = String(e).slice(0, 200); }
      check(".tad file: default string format loads with urlsAsHyperlinks false",
        !!vp && vp.defaultFormats.get("string").urlsAsHyperlinks === false, err);
      check(".tad file: column format loads with urlsAsHyperlinks false",
        !!vp && vp.columnFormats.get("u").urlsAsHyperlinks === false, err);
      let vp2 = null, err2 = "";
      try { vp2 = VP.ViewParams.deserialize({ ...saved, defaultFormats: null, columnFormats: { u: null } }); }
      catch (e) { err2 = String(e).slice(0, 200); }
      check(".tad file: null formats do not crash", !!vp2 && vp2.columnFormats.get("u") === undefined, err2);
    }

    const tsCol = { kind: "timestamp", stringRender: (v) => String(v) };
    check("Quick Copy keeps milliseconds", TC.rawCellText("2024-01-31T08:15:00.250Z", tsCol) === "2024-01-31 08:15:00.250",
      TC.rawCellText("2024-01-31T08:15:00.250Z", tsCol));
    check("Quick Copy drops a zero fraction", TC.rawCellText("2024-01-31T08:15:00.000Z", tsCol) === "2024-01-31 08:15:00");
    check("Quick Copy midnight timestamp -> date", TC.rawCellText("2024-01-31T00:00:00.000Z", tsCol) === "2024-01-31");
    check("Quick Copy list value is JSON, not [object Object]",
      TC.rawCellText([1, 2n, "a"], null) === '[1,"2","a"]', TC.rawCellText([1, 2n, "a"], null));
    check("Quick Copy blob value", TC.rawCellText(new Uint8Array([1, 2]), null) === "[1,2]");
  }

  await conn.close();
  await db.close();
  console.log(failures === 0 ? "\nRESULT: PASS" : `\nRESULT: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
