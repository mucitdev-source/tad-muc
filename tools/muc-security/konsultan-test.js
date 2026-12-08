/**
 * Regression test for docs/PRD-produktivitas-konsultan.md:
 *
 *  - F3 count distinct: correct at every pivot level, in the sort query and
 *    in the grand total; only whitelisted aggregate names pass the validator.
 *  - F4 multi-value filters: "=" / "<>" with a list on numeric columns become
 *    IN / NOT IN with numeric literals.
 *  - F5 number formats: "1.234.567,89" / "1,234,567.89" / SAP "1.000-" read
 *    as numbers, format detection, failed-value count.
 *  - F2 search: the search filter (all columns, number aware, literal %).
 *  - F1 Excel export: the .xlsx written by tad-app reads back with the
 *    project's own xlsx reader, no formulas, safe XML, sheet split.
 *
 * Runs against a real in-memory DuckDB through reltab-duckdb, like the Tad
 * main process.
 *
 * usage (after building reltab, aggtree, reltab-duckdb and tadviewer):
 *   node tools/muc-security/konsultan-test.js
 */
const path = require("path");
const fs = require("fs");

const ROOT = path.join(__dirname, "..", "..");
const R = require(path.join(ROOT, "packages", "reltab", "dist", "reltab.js"));
const RD = require(path.join(ROOT, "packages", "reltab-duckdb", "dist", "reltab-duckdb.js"));
const AT = require(path.join(ROOT, "packages", "aggtree", "dist", "aggtree.js"));
const { Database } = require(require.resolve("duckdb-async", {
  paths: [path.join(ROOT, "packages", "reltab-duckdb")],
}));
const ts = require(require.resolve("typescript", { paths: [ROOT] }));
require(require.resolve("loglevel", { paths: [path.join(ROOT, "packages", "reltab-duckdb")] })).setLevel("warn");

// Load a tadviewer TypeScript module (relative imports and reltab resolved).
const tvCache = {};
const loadTv = (relPath) => {
  if (tvCache[relPath]) return tvCache[relPath].exports;
  const file = path.join(ROOT, "packages", "tadviewer", "src", relPath);
  const out = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
  }).outputText;
  const m = { exports: {} };
  tvCache[relPath] = m;
  const req = (name) => {
    if (name === "reltab") return R;
    if (name === "aggtree") return AT;
    if (name.startsWith("./")) return loadTv(name.slice(2) + ".ts");
    return require(require.resolve(name, { paths: [path.join(ROOT, "packages", "tadviewer")] }));
  };
  new Function("module", "exports", "require", out)(m, m.exports, req);
  return m.exports;
};

// temp files of all tests, removed once the database is closed
const TMP = fs.mkdtempSync(path.join(require("os").tmpdir(), "tad-konsultan-"));

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const errText = (e) => String(e && e.message ? e.message : e).slice(0, 200);

/** query -> JSON -> validated query, the way a renderer request arrives */
const roundTrip = (query) => R.deserializeQueryReq(JSON.stringify({ query })).query;

const testCountDistinct = async (driver, dsc) => {
  console.log("F3 count distinct:");
  await driver.runSqlQuery(`
    CREATE TABLE t_cd AS SELECT * FROM (VALUES
      ('2024-01', 'PT A', 10, 1.5), ('2024-01', 'PT A', 20, 1.5), ('2024-01', 'PT B', 10, 2.5),
      ('2024-01', NULL, 30, NULL), ('2024-02', 'PT A', 40, 3.5), ('2024-02', 'PT C', 40, 3.5),
      ('2024-02', 'PT D', 50, 4.5), ('2024-02', 'PT D', 60, 4.5), ('2024-03', 'PT A', 70, 5.5),
      ('2024-03', 'PT A', 70, 5.5)
    ) v(bulan, vendor, akun, nilai)`);
  // 10 vendors in one month: text order would put "10" before "2"
  await driver.runSqlQuery(`INSERT INTO t_cd SELECT '2024-04', 'V' || i, 80, 1.0 FROM range(10) t(i)`);
  const base = roundTrip(R.tableQuery("t_cd"));
  const schema = await dsc.getSchema(base);

  check("count distinct offered for text columns",
    R.aggFns(schema.columnType("vendor")).includes("countDistinct"));
  check("count distinct offered for numeric columns",
    R.aggFns(schema.columnType("akun")).includes("countDistinct"));
  check("count distinct not offered for date columns",
    !R.aggFns(R.DuckDBDialect.columnTypes["DATE"]).includes("countDistinct"));
  check("menu label", R.aggFnDisplayName("countDistinct") === "count distinct");

  const direct = await driver.runSqlQuery(
    "SELECT bulan, count(DISTINCT vendor) AS v, count(DISTINCT akun) AS a FROM t_cd GROUP BY bulan");
  const want = {};
  direct.forEach((r) => { want[r.bulan] = [Number(r.v), Number(r.a)]; });
  const total = (await driver.runSqlQuery(
    "SELECT count(DISTINCT vendor) AS v, count(DISTINCT akun) AS a FROM t_cd"))[0];

  // PivotRequester fills an aggregate for every column, "Rec" included
  const aggMap = { vendor: "countDistinct", akun: "countDistinct", nilai: "sum", bulan: "uniq", Rec: "sum" };
  let rows = null, err = "";
  try {
    const bs = await AT.getBaseSchema(dsc, base, true);
    const tree = AT.vpivot(dsc, base, bs, ["bulan"], "vendor", true, [["vendor", false]], aggMap, true);
    const open = new AT.PathTree().open(["2024-01"]);
    rows = (await dsc.evalQuery(roundTrip(tree.getSortedTreeQuery(open)))).rowData;
  } catch (e) { err = errText(e); }
  check("pivot with count distinct runs (validator + DuckDB)", !!rows, err);
  if (rows) {
    const root = rows.find((r) => r._depth === 0);
    check("grand total = COUNT(DISTINCT) over all rows (not the sum of subtotals)",
      !!root && Number(root.vendor) === Number(total.v) && Number(root.akun) === Number(total.a),
      root && `vendor ${root.vendor}/${total.v}, akun ${root.akun}/${total.a}`);
    const level1 = rows.filter((r) => r._depth === 1);
    const okLevel = level1.length === 4 && level1.every((r) =>
      want[r._pivot] && Number(r.vendor) === want[r._pivot][0] && Number(r.akun) === want[r._pivot][1]);
    check("every subtotal = COUNT(DISTINCT) of its group",
      okLevel, JSON.stringify(level1.map((r) => [r._pivot, String(r.vendor), String(r.akun)])));
    const leaves = rows.filter((r) => r._depth === 2);
    check("opened leaf rows keep their text values in the same column",
      leaves.length === 4 && leaves.some((r) => r.vendor === "PT B"),
      JSON.stringify(leaves.map((r) => r.vendor)));
    check("NULL is not counted (2024-01 has PT A, PT B, NULL -> 2)",
      want["2024-01"][0] === 2 && level1.some((r) => r._pivot === "2024-01" && Number(r.vendor) === 2));
  }

  // sort by the counted text column: numeric order of the counts
  let sorted = null, sErr = "";
  try {
    const bs = await AT.getBaseSchema(dsc, base, true);
    const tree = AT.vpivot(dsc, base, bs, ["bulan"], null, false, [["vendor", false]], aggMap, true);
    sorted = (await dsc.evalQuery(roundTrip(tree.getSortedTreeQuery(new AT.PathTree())))).rowData
      .filter((r) => r._depth === 1).map((r) => r._pivot);
  } catch (e) { sErr = errText(e); }
  // 2024-04: 10 vendors, 2024-02: 3, 2024-01: 2, 2024-03: 1
  check("pivot sorted by count distinct descending (numeric, not text order)",
    !!sorted && sorted.join(",") === "2024-04,2024-02,2024-01,2024-03", sErr || JSON.stringify(sorted));

  // validator: only known aggregate names
  const bad = { operator: "groupBy", cols: ["bulan"], aggs: [["countDistinct; DROP TABLE t_cd", "vendor"]],
    from: { operator: "table", tableName: "t_cd" } };
  let rejected = false;
  try { R.deserializeQueryReq(JSON.stringify({ query: { _rep: bad } })); } catch (e) { rejected = true; }
  check("validator rejects an unknown aggregate name", rejected);
};

const testMultiValue = async (driver, dsc) => {
  console.log("F4 multi-value filter rows:");
  const MV = loadTv("multiValueFilter.ts");
  const CF = loadTv("columnFilter.ts");
  await driver.runSqlQuery(`
    CREATE TABLE t_gl AS SELECT * FROM (VALUES
      (2081000000, 'Utang', DATE '2024-01-05', 100.0), (5000400030, 'Biaya', DATE '2024-01-06', 200.0),
      (5000400031, 'Biaya', DATE '2024-02-01', 300.0), (2081000000, 'Utang', DATE '2024-02-02', 400.0)
    ) v("G/LAccount", nama, tanggal, nilai)`);
  const base = R.tableQuery("t_gl");
  const schema = await dsc.getSchema(base);
  const run = async (relExp) => {
    const q = roundTrip(base.filter(new R.FilterExp("AND", [relExp])));
    return (await dsc.evalQuery(q)).rowData;
  };

  const inExp = MV.mkMultiRelExp("G/LAccount", "EQ", [2081000000, 5000400030]);
  const sql = inExp.toSqlWhere(R.DuckDBDialect);
  check("two '=' values on a BIGINT column -> IN with numeric literals",
    inExp.op === "IN" && sql === '"G/LAccount" IN (2081000000, 5000400030)', sql);
  let rows = null, err = "";
  try { rows = await run(inExp); } catch (e) { err = errText(e); }
  check("IN on the numeric column returns the rows of both accounts",
    !!rows && rows.length === 3 && rows.every((r) => [2081000000, 5000400030].includes(Number(r["G/LAccount"]))),
    err || (rows && rows.length + " rows"));
  const notIn = MV.mkMultiRelExp("G/LAccount", "NEQ", [2081000000, 5000400030]);
  let nRows = null;
  try { nRows = await run(notIn); } catch (e) { err = errText(e); }
  check("'<>' with two values -> NOT IN", notIn.op === "NOTIN" && !!nRows && nRows.length === 1,
    err || (nRows && nRows.length + " rows"));
  const one = MV.mkMultiRelExp("G/LAccount", "EQ", [5000400030, 5000400030]);
  check("one distinct value stays a plain '='", one.op === "EQ" && one.rhs.val === 5000400030);
  check("no value -> no condition", MV.mkMultiRelExp("G/LAccount", "EQ", []) === null);

  const dateIn = MV.mkMultiRelExp("tanggal", "EQ", ["2024-01-05", "2024-02-02"]);
  let dRows = null;
  try { dRows = await run(dateIn); } catch (e) { err = errText(e); }
  check("several '=' dates -> IN on a DATE column", !!dRows && dRows.length === 2, err);

  const pasted = MV.parseChipPaste("2081000000\r\n5000400030\r\n2081000000\r\n", true);
  check("pasted list -> chips, duplicates dropped",
    JSON.stringify(pasted.values) === "[2081000000,5000400030]" && pasted.invalid.length === 0,
    JSON.stringify(pasted));
  const pastedTabs = MV.parseChipPaste("2081000000\t5000400030\tabc", true);
  check("pasted row from Excel (tabs) -> chips, text that is not a number reported",
    pastedTabs.values.length === 2 && pastedTabs.invalid.join() === "abc", JSON.stringify(pastedTabs));
  check("number typed with dots -> 2081000000", MV.parseChipValue("2.081.000.000", true) === 2081000000);
  check("number typed with commas -> 2081000000", MV.parseChipValue("2,081,000,000", true) === 2081000000);
  check("text column keeps the text as typed", MV.parseChipValue("PT A", false) === "PT A");

  const eq1 = new R.BinRelExp("EQ", R.col("G/LAccount"), R.constVal(2081000000));
  const eq2 = new R.BinRelExp("EQ", R.col("G/LAccount"), R.constVal(5000400030));
  const other = new R.BinRelExp("GT", R.col("nilai"), R.constVal(0));
  const groups = MV.mergeableEqRows("AND", [eq1, other, eq2]);
  check("AND of two '=' rows on one column is detected",
    groups.length === 1 && groups[0].columnId === "G/LAccount" && groups[0].rows.join() === "0,2",
    JSON.stringify(groups));
  check("OR of the same rows is fine (no hint)", MV.mergeableEqRows("OR", [eq1, eq2]).length === 0);
  const merged = MV.mergeEqRows([eq1, other, eq2], groups[0]);
  const kept = merged.filter((r) => r != null);
  check("merge -> one IN row with both values, the other row deleted",
    kept.length === 2 && merged[0].op === "IN" && merged[0].rhs.val.join() === "2081000000,5000400030" && !(2 in merged),
    kept.map((r) => r.toSqlWhere(R.DuckDBDialect)).join(" | "));
  const mRows = await dsc.evalQuery(roundTrip(base.filter(new R.FilterExp("AND", kept))));
  check("merged filter returns rows (before the merge it returned none)", mRows.rowData.length === 3);

  const chips = MV.chipsOf(inExp, schema);
  check("saved numeric IN reopens as '=' with chips",
    !!chips && chips.op === "EQ" && chips.values.length === 2, JSON.stringify(chips));
  const textIn = new R.BinRelExp("IN", R.col("nama"), R.constVal(["Utang", "Biaya"]));
  check("text IN keeps the checklist editor", MV.chipsOf(textIn, schema) === null);
  const decoded = CF.decodeColumnFilter([inExp], "number");
  check("column header popup keeps a numeric IN as an unchanged 'other' filter",
    decoded.kind === "other", JSON.stringify(decoded));

  // validator: list values are strings or finite numbers only
  const listQuery = (val) => ({ _rep: { operator: "filter", from: { operator: "table", tableName: "t_gl" },
    fexp: { expType: "FilterExp", op: "AND", opArgs: [{ expType: "BinRelExp", op: "IN",
      lhs: { expType: "ColRef", colName: "nama" }, rhs: { expType: "ConstVal", val } }] } } });
  const rejects = (val) => {
    try { R.deserializeQueryReq(JSON.stringify({ query: listQuery(val) })); return false; }
    catch (e) { return true; }
  };
  check("validator accepts a list of numbers", !rejects([1, 2.5]));
  check("validator rejects null in a list", rejects(["a", null]));
  check("validator rejects an object in a list", rejects(["a", { expType: "ColRef", colName: "x" }]));
  check("validator rejects a nested list", rejects([["a"]]));
  check("validator rejects a boolean in a list", rejects([true]));
};

const testNominal = async (driver, dsc) => {
  console.log("F5 amounts written with '.' and ',':");
  const NF = loadTv("numberFormat.ts");
  const CT = loadTv("columnTypes.ts");
  const dir = path.join(TMP, "nominal");
  fs.mkdirSync(dir);
  try {
    // what Tad does when a CSV is opened (reltab-duckdb csvimport)
    const idCsv = path.join(dir, "id.csv");
    fs.writeFileSync(idCsv, "akun;nominal\n2081000000;1.234.567,89\n5000400030;2.500,00\n" +
      "5000400031;(1.000,50)\n5000400032;1.234.567,89-\n5000400033;-750\n5000400034;Rp 1.500.000\n" +
      "5000400035;abc\n5000400036;\n5000400037;1,5\n");
    await driver.runSqlQuery(`CREATE TABLE t_id AS SELECT * FROM read_csv_auto(${R.sqlStringLiteral(R.DuckDBDialect, idCsv)})`);
    const raw = R.tableQuery("t_id");
    const rawS = await dsc.getSchema(raw);
    check("DuckDB reads Indonesian amounts as text (the problem)", rawS.columnType("nominal").sqlTypeName === "VARCHAR");
    const dec = await dsc.evalQuery(roundTrip(CT.applyColumnTypes(raw, rawS.columns.slice(), rawS, { nominal: "DECIMAL" })));
    check("old DECIMAL choice: 1.234.567,89 became empty (shown in the preview now)",
      dec.rowData[0].nominal === null);

    const conv = roundTrip(CT.applyColumnTypes(raw, rawS.columns.slice(), rawS, { nominal: CT.NOMINAL_ID }));
    const cs = await dsc.getSchema(conv);
    check("NOMINAL column is a real number column", cs.columnType("nominal").kind === "real",
      cs.columnType("nominal").sqlTypeName);
    const got = (await dsc.evalQuery(conv.sort([["akun", true]]))).rowData.map((r) => r.nominal);
    const want = [1234567.89, 2500, -1000.5, -1234567.89, -750, 1500000, null, null, 1.5];
    check("Indonesian amounts, (x), x-, -x, Rp, text -> numbers / empty",
      JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
    const sum = (await dsc.evalQuery(conv.groupBy([], [["sum", "nominal"]]))).rowData[0].nominal;
    check("sum of the converted column", Math.abs(sum - (1234567.89 + 2500 - 1000.5 - 1234567.89 - 750 + 1500000 + 1.5)) < 1e-6,
      String(sum));

    const enCsv = path.join(dir, "en.csv");
    fs.writeFileSync(enCsv, 'akun,nominal\n1,"1,234,567.89"\n2,"(2,500.00)"\n3,750\n4,"1,234.5-"\n');
    await driver.runSqlQuery(`CREATE TABLE t_en AS SELECT * FROM read_csv_auto(${R.sqlStringLiteral(R.DuckDBDialect, enCsv)})`);
    const rawE = R.tableQuery("t_en");
    const rawES = await dsc.getSchema(rawE);
    const convE = roundTrip(CT.applyColumnTypes(rawE, rawES.columns.slice(), rawES, { nominal: CT.NOMINAL_EN }));
    const gotE = (await dsc.evalQuery(convE.sort([["akun", true]]))).rowData.map((r) => r.nominal);
    check("English amounts -> numbers", JSON.stringify(gotE) === "[1234567.89,-2500,750,-1234.5]", JSON.stringify(gotE));

    // filters and pivots work on the converted column
    const fq = roundTrip(conv.filter(R.and().gt(R.col("nominal"), R.constVal(1000))));
    check("range filter on the converted column", (await dsc.evalQuery(fq)).rowData.length === 3);

    // format detection
    check("detect: Indonesian", NF.detectNumberStyle(["1.234.567,89", "2.500,00", "750"]) === "id");
    check("detect: English", NF.detectNumberStyle(["1,234,567.89", "2,500.00"]) === "en");
    check("detect: SAP trailing minus", NF.detectNumberStyle(["1.234,00-", "5,50"]) === "id");
    check("detect: 1.234 alone is ambiguous", NF.detectNumberStyle(["1.234", "5.678"]) === "ambiguous");
    check("detect: plain numbers -> en (read the same)", NF.detectNumberStyle(["1234", "-5"]) === "en");
    check("detect: text -> none", NF.detectNumberStyle(["PT A", "PT B"]) === "none");
    check("classify 0.123 as a decimal, not thousands", NF.classifyAmount("0.123") === "en");
    check("classify 1.234,5.6 as invalid", NF.classifyAmount("1.234,5.6") === "invalid");
    check("looks like amounts: GL amount column",
      NF.looksLikeAmounts(["1.234.567,89", "2.500,00", "(1.000,50)", "750", "12.000", "3,5"]));
    check("does not look like amounts: account codes",
      !NF.looksLikeAmounts(["2081000000", "5000400030", "0012", "0013", "0014"]));
    check("does not look like amounts: names", !NF.looksLikeAmounts(["PT A", "PT B", "PT C", "PT D", "PT E"]));

    const sample = await CT.sampleColumnValues(dsc, raw, rawS, "nominal");
    check("sample: distinct non-empty values as text", sample.length === 8 && !sample.includes(""),
      JSON.stringify(sample));
    check("sample of the CSV column detects Indonesian", NF.detectNumberStyle(sample) === "id");

    const choiceId = CT.columnTypeChoice(CT.NOMINAL_ID);
    const pv = await CT.previewConversion(dsc, raw, rawS, "nominal", choiceId);
    check("preview: 8 non-empty values, 1 cannot be read ('abc'; the empty value is not counted)",
      pv.nonEmpty === 8 && pv.failed === 1 && pv.failedSamples.join() === "abc", JSON.stringify(pv));
    check("preview: samples show original -> number",
      pv.samples.length === 8 && pv.samples.some((s) => s.from === "1.234.567,89" && s.to === 1234567.89));
    const pvDec = await CT.previewConversion(dsc, raw, rawS, "nominal", CT.columnTypeChoice("DECIMAL"));
    check("preview warns for the old DECIMAL choice (7 of 8 values lost)", pvDec.failed === 7, String(pvDec.failed));

    // .tad: names stored, the auto entry never
    const kept = CT.sanitizeColumnTypes({ nominal: CT.NOMINAL_ID, akun: CT.NOMINAL_AUTO }, ["nominal", "akun"]);
    check(".tad keeps NOMINAL (1.234.567,89), drops the auto entry",
      kept.nominal === CT.NOMINAL_ID && kept.akun === undefined, JSON.stringify(kept));

    // validator: only the two styles
    const badStyle = { _rep: { operator: "extend", colId: "x", colExp: { expType: "ParseNumberExp",
      subExp: { expType: "ColRef", colName: "nominal" }, style: "id'); DROP TABLE t_id; --" }, opts: {},
      from: { operator: "table", tableName: "t_id" } } };
    let rejected = false;
    try { R.deserializeQueryReq(JSON.stringify({ query: badStyle })); } catch (e) { rejected = true; }
    check("validator rejects a style other than id / en", rejected);
  } finally {
    // removed in main() after the database is closed (DuckDB holds the CSVs open)
  }
};

const testSearch = async (driver, dsc) => {
  console.log("F2 search (Ctrl+F):");
  const SF = loadTv("searchFilter.ts");
  await driver.runSqlQuery(`
    CREATE TABLE t_cari AS SELECT * FROM (VALUES
      ('FP-0123', 'PT Maju', 1500000.0, DATE '2024-01-05', 1),
      ('FP-0456', 'PT 0123 Jaya', 2500.5, DATE '2024-01-06', 2),
      ('FP-0789', 'Diskon 50% Akhir', 750.0, DATE '2024-02-01', 3),
      ('FP-0999', 'Diskon 50 persen', 99.0, DATE '2024-02-02', 4),
      ('FP-1000', 'biaya ADMIN', 12.0, NULL, 5)
    ) v(faktur, nama, dpp, tanggal, no)`);
  const base = R.tableQuery("t_cari");
  const schema = await dsc.getSchema(base);
  const cols = schema.columns.slice();
  const find = async (term, columns = cols, fe = new R.FilterExp()) => {
    const s = SF.buildSearchFilter(schema, columns, term);
    const q = roundTrip(base.filter(SF.combineFilters(fe, s)).sort([["no", true]]));
    return (await dsc.evalQuery(q)).rowData.map((r) => Number(r.no));
  };
  let r = null, err = "";
  try { r = await find("0123"); } catch (e) { err = errText(e); }
  check("'0123' found in any column (faktur, nama)", !!r && r.join() === "1,2", err || JSON.stringify(r));
  check("case-insensitive ('admin' finds 'biaya ADMIN')", (await find("admin")).join() === "5");
  check("'%' is literal ('50%' finds only '50% Akhir')", (await find("50%")).join() === "3");
  check("'1.500.000' finds the number 1500000", (await find("1.500.000")).join() === "1");
  check("'2500.5' finds the decimal value", (await find("2500.5")).join() === "2");
  check("dates are searched as text ('2024-02')", (await find("2024-02")).join() === "3,4");
  check("one column only ('0123' in faktur)", (await find("0123", ["faktur"])).join() === "1");
  check("1 character -> no search", SF.buildSearchFilter(schema, cols, "a") === null);
  check("Rec column is never searched",
    SF.buildSearchFilter(schema, ["Rec", "nama"], "PT").opArgs.length === 1);

  const userFilter = new R.FilterExp("AND", [new R.BinRelExp("GT", R.col("dpp"), R.constVal(100))]);
  check("search AND the user's filter", (await find("Diskon", cols, userFilter)).join() === "3");
  const orFilter = new R.FilterExp("OR", [
    new R.BinRelExp("EQ", R.col("no"), R.constVal(1)), new R.BinRelExp("EQ", R.col("no"), R.constVal(3))]);
  const combined = SF.combineFilters(orFilter, SF.buildSearchFilter(schema, cols, "Diskon"));
  check("an OR filter is kept whole as a group", combined.op === "AND" && combined.opArgs.length === 2 &&
    combined.opArgs[0].op === "OR", combined.toSqlWhere(R.DuckDBDialect).slice(0, 120));
  check("OR filter AND search -> only row 3", (await find("Diskon", cols, orFilter)).join() === "3");

  // ViewParams: the search is used by the view and the export, never saved
  const VP = loadTv("ViewParams.ts");
  const s = SF.buildSearchFilter(schema, cols, "0123");
  const vp = new VP.ViewParams().set("searchExp", s).set("searchText", "0123");
  check("effective filter includes the search", vp.effectiveFilterExp().opArgs.length === 1 &&
    vp.effectiveFilterExp().opArgs[0] === s);
  const restored = VP.ViewParams.deserialize({ ...vp.toJS(), openPaths: { _rep: {} } });
  check(".tad file: a search inside the file is ignored",
    restored.searchExp === null && restored.searchText === "", String(restored.searchText));
  const src = fs.readFileSync(path.join(ROOT, "packages", "tad-app", "src", "electronRenderMain.tsx"), "utf8");
  check("Save As drops the search; export uses effectiveFilterExp",
    /searchExp: _searchExp/.test(src) && /baseQuery\.filter\(viewParams\.effectiveFilterExp\(\)\)/.test(src));
};

/** text of one entry of a ZIP file (yauzl, as the app's own reader uses) */
const readZipEntry = (file, name) => {
  const yauzl = require(require.resolve("yauzl", { paths: [path.join(ROOT, "packages", "tad-app")] }));
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      let found = null;
      zip.on("entry", (e) => {
        if (e.fileName !== name) return zip.readEntry();
        zip.openReadStream(e, (err2, rs) => {
          if (err2) return reject(err2);
          const chunks = [];
          rs.on("data", (c) => chunks.push(c));
          rs.on("end", () => { found = Buffer.concat(chunks).toString("utf8"); zip.close(); resolve(found); });
        });
      });
      zip.on("end", () => { if (found === null) resolve(null); });
      zip.readEntry();
    });
  });
};

const testXlsxExport = async (driver, dsc) => {
  console.log("F1 export to Excel (.xlsx):");
  const { loadTs } = require("./ts-loader");
  const XW = loadTs(path.join(ROOT, "packages", "tad-app", "app", "xlsxWriter.ts"));
  const RDR = loadTs(path.join(ROOT, "packages", "tad-app", "app", "excel", "xlsxStreamReader.ts"));
  const dir = path.join(TMP, "xlsx");
  fs.mkdirSync(dir);
  const exportRows = async (query, file, rowsPerSheet) => {
    // the same steps as exportXlsx in tad-app/app/fileExport.ts
    const schema = await dsc.getSchema(query);
    const cols = schema.columns.map((c) => ({
      header: schema.displayName(c), kind: schema.columnType(c).kind, sqlTypeName: schema.columnType(c).sqlTypeName }));
    const w = new XW.XlsxWriter(file, cols, rowsPerSheet);
    await w.opened();
    const total = await dsc.rowCount(query);
    for (let off = 0; off < total; off += 10000) {
      const res = await dsc.evalQuery(query, off, 10000);
      await w.writeRows(res.rowData.map((r) => schema.columns.map((c) => r[c])));
    }
    return w.finish();
  };
  try {
    await driver.runSqlQuery(`
      CREATE TABLE t_x AS SELECT * FROM (VALUES
        (1, 1500000.25, '0012', '0123456789012345'::VARCHAR, 1234567890123456::BIGINT, DATE '2024-01-31',
         TIMESTAMP '2024-01-31 08:15:00', true, '=CMD|'' /C calc''!A0'),
        (2, -7.5, 'teks <b>&"x"</b>', NULL, 99::BIGINT, NULL, NULL, false, '+1+1'),
        (3, NULL, 'kontrol' || chr(1) || 'x 😀', '12', NULL, DATE '1999-12-31', NULL, NULL, '@SUM(A1)')
      ) v(no, nilai, kode, npwp_teks, npwp_angka, tanggal, waktu, aktif, rumus)`);
    const q = R.tableQuery("t_x").sort([["no", true]]);
    const file = path.join(dir, "hasil.xlsx");
    let res = null, err = "";
    try { res = await exportRows(q, file); } catch (e) { err = errText(e); }
    check("export writes the workbook", !!res && fs.existsSync(file) && res.rows === 3 && res.sheets === 1,
      err || JSON.stringify(res));
    check("no temporary file left next to it", fs.readdirSync(dir).join() === "hasil.xlsx", fs.readdirSync(dir).join());

    const scan = (await RDR.scanWorkbook(file, "hasil.xlsx", { maxRows: 10 }))[0];
    const [hdr, r1, r2, r3] = scan.rows;
    const k1 = scan.kinds[1];
    check("read back by the app's own .xlsx reader: header row",
      hdr.join() === "no,nilai,kode,npwp_teks,npwp_angka,tanggal,waktu,aktif,rumus", hdr.join());
    check("numbers stay numbers", r1[1] === "1500000.25" && k1[1] === "float" && r2[1] === "-7.5", `${r1[1]} ${k1[1]}`);
    check("leading zero text stays text ('0012')", r1[2] === "0012" && k1[2] === "text");
    check("16-digit BIGINT written as text (no Excel rounding)", r1[4] === "1234567890123456" && k1[4] === "text",
      `${r1[4]} ${k1[4]}`);
    check("small BIGINT is a number", r2[4] === "99" && scan.kinds[2][4] === "int", `${r2[4]} ${scan.kinds[2][4]}`);
    check("DATE -> Excel date", r1[5] === "2024-01-31" && k1[5] === "date", `${r1[5]} ${k1[5]}`);
    check("TIMESTAMP -> Excel date+time", /^2024-01-31[ T]08:15:00/.test(r1[6]) && k1[6] === "timestamp",
      `${r1[6]} ${k1[6]}`);
    check("boolean", ["TRUE", "true", "1"].includes(String(r1[7])) && k1[7] === "bool", `${r1[7]} ${k1[7]}`);
    check("NULL -> empty cell", r2[3] === null && r2[5] === null, JSON.stringify([r2[3], r2[5]]));
    check("formula-looking text stays text", r1[8] === "=CMD|' /C calc'!A0" && r2[8] === "+1+1" && r3[8] === "@SUM(A1)" &&
      k1[8] === "text", JSON.stringify([r1[8], k1[8]]));
    check("markup kept as text", r2[2] === 'teks <b>&"x"</b>', r2[2]);
    check("control character removed, emoji kept", r3[2] === "kontrolx 😀", JSON.stringify(r3[2]));

    const sheetXml = await readZipEntry(file, "xl/worksheets/sheet1.xml");
    check("no formula element in the sheet", !!sheetXml && !/<f[ >]/.test(sheetXml));
    check("header frozen and AutoFilter on", /state="frozen"/.test(sheetXml) && /<autoFilter ref="A1:I4"\/>/.test(sheetXml));
    const core = await readZipEntry(file, "docProps/core.xml");
    check("document properties hold no user name or path", /Tad MUC/.test(core) &&
      !core.includes(require("os").userInfo().username) && !core.includes(dir));

    // sheet split (small sheet size; the real limit is the Excel one)
    check("rows per sheet = Excel limit 1,048,575 (+ header)", XW.MAX_DATA_ROWS_PER_SHEET === 1048575);
    await driver.runSqlQuery("CREATE TABLE t_split AS SELECT i AS no FROM range(7) t(i)");
    const sFile = path.join(dir, "split.xlsx");
    const sRes = await exportRows(R.tableQuery("t_split").sort([["no", true]]), sFile, 3);
    const sScan = await RDR.scanWorkbook(sFile, "split.xlsx", { maxRows: 10 });
    check("7 rows, 3 per sheet -> 3 sheets named Data, Data (2), Data (3)",
      sRes.sheets === 3 && sScan.map((s) => s.sheetName).join() === "Data,Data (2),Data (3)",
      JSON.stringify(sScan.map((s) => s.sheetName)));
    check("every sheet has the header and its rows",
      sScan.map((s) => s.rows.map((r) => r[0]).join("|")).join(" / ") === "no|0|1|2 / no|3|4|5 / no|6",
      sScan.map((s) => s.rows.map((r) => r[0]).join("|")).join(" / "));

    // long cell cut at Excel's limit and counted
    const lFile = path.join(dir, "long.xlsx");
    const lw = new XW.XlsxWriter(lFile, [{ header: "isi", kind: "string", sqlTypeName: "VARCHAR" }]);
    await lw.opened();
    await lw.writeRows([["x".repeat(40000)], ["pendek"]]);
    const lRes = await lw.finish();
    // (the reader's scan shortens cells for its preview, so look at the XML)
    const lXml = await readZipEntry(lFile, "xl/worksheets/sheet1.xml");
    const longRun = (lXml.match(/x+/g) || []).reduce((m, r) => Math.max(m, r.length), 0);
    check("cell over 32,767 characters cut and reported", lRes.truncatedCells === 1 && longRun === 32767,
      `${lRes.truncatedCells} cut, ${longRun} chars`);

    // empty result: header only
    const eFile = path.join(dir, "kosong.xlsx");
    const eRes = await exportRows(R.tableQuery("t_x").filter(R.and().eq(R.col("no"), R.constVal(-1))), eFile);
    const eScan = (await RDR.scanWorkbook(eFile, "kosong.xlsx", { maxRows: 5 }))[0];
    check("0 rows -> workbook with the header only", eRes.rows === 0 && eScan.rows.length === 1);

    // failure: nothing left behind
    const fDir = path.join(dir, "gagal");
    fs.mkdirSync(fDir);
    const fw = new XW.XlsxWriter(path.join(fDir, "x.xlsx"), [{ header: "a", kind: "string", sqlTypeName: "VARCHAR" }]);
    await fw.opened();
    await fw.writeRows([["a"], ["b"]]);
    await fw.abort();
    check("aborted export leaves no .xlsx and no temp file", fs.readdirSync(fDir).length === 0, fs.readdirSync(fDir).join());
    let openErr = false;
    const bad = new XW.XlsxWriter(path.join(dir, "tidak-ada", "x.xlsx"), [{ header: "a", kind: "string", sqlTypeName: "VARCHAR" }]);
    try { await bad.opened(); } catch (e) { openErr = true; }
    await bad.abort();
    check("missing folder fails before any row is read", openErr);

    // main process whitelist
    const appSrc = fs.readFileSync(path.join(ROOT, "packages", "tad-app", "app", "appWindow.ts"), "utf8");
    check("export whitelist is csv, parquet, xlsx only",
      /const EXPORT_FORMATS = new Set\(\["csv", "parquet", "xlsx"\]\);/.test(appSrc));
    check("file extension must match the format (.xlsx)", /path\.extname\(resolved\)\.toLowerCase\(\) !== "\." \+ exportFormat/.test(appSrc));

    // speed: 200,000 rows x 6 columns
    await driver.runSqlQuery(`CREATE TABLE t_big AS SELECT i AS no, 'FP-' || i AS faktur, i * 1.5 AS dpp,
      DATE '2024-01-01' + CAST(i % 365 AS INTEGER) AS tgl, 'PT ' || (i % 500) AS vendor, i % 7 = 0 AS flag FROM range(200000) t(i)`);
    const t0 = Date.now();
    const bRes = await exportRows(R.tableQuery("t_big"), path.join(dir, "besar.xlsx"));
    const ms = Date.now() - t0;
    const mb = fs.statSync(path.join(dir, "besar.xlsx")).size / 1e6;
    check("200.000 rows exported", bRes.rows === 200000, `${ms} ms, ${mb.toFixed(1)} MB`);
  } finally {
    // removed in main()
  }
};

const main = async () => {
  const db = await Database.create(":memory:");
  const conn = await db.connect();
  const driver = new RD.DuckDBDriver(":memory:", db, conn);
  const dsc = new R.DbDataSource(driver);

  await testCountDistinct(driver, dsc);
  await testMultiValue(driver, dsc);
  await testNominal(driver, dsc);
  await testSearch(driver, dsc);
  await testXlsxExport(driver, dsc);

  await conn.close();
  await db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failures === 0 ? "\nRESULT: PASS" : `\nRESULT: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
