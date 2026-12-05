/**
 * Minimal on-the-fly TypeScript loader for the regression tests: transpiles
 * tad-app sources with the repository's typescript and resolves
 *   ./relative  -> .ts file next to it
 *   reltab, reltab-duckdb, aggtree -> the package's dist build
 *   anything else -> resolved from packages/tad-app
 * Also used inside worker threads (see excel-import-test.js).
 */
const path = require("path");
const fs = require("fs");

const ROOT = path.join(__dirname, "..", "..");
const APP = path.join(ROOT, "packages", "tad-app");
const ts = require(require.resolve("typescript", { paths: [ROOT] }));

const DIST = {
  reltab: path.join(ROOT, "packages", "reltab", "dist", "reltab.js"),
  "reltab-duckdb": path.join(ROOT, "packages", "reltab-duckdb", "dist", "reltab-duckdb.js"),
  aggtree: path.join(ROOT, "packages", "aggtree", "dist", "aggtree.js"),
};

const cache = {};
const loadTs = (file) => {
  if (cache[file]) return cache[file].exports;
  const out = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2019,
      esModuleInterop: true,
    },
    fileName: file,
  }).outputText;
  const m = { exports: {} };
  cache[file] = m;
  const dir = path.dirname(file);
  const req = (name) => {
    if (name.startsWith("./") || name.startsWith("../")) {
      const p = path.join(dir, name);
      return fs.existsSync(p + ".ts") ? loadTs(p + ".ts") : require(p);
    }
    if (DIST[name]) return require(DIST[name]);
    return require(require.resolve(name, { paths: [APP] }));
  };
  new Function("module", "exports", "require", "__filename", "__dirname", out)(
    m, m.exports, req, file, dir
  );
  return m.exports;
};

module.exports = { loadTs, ROOT, APP };
