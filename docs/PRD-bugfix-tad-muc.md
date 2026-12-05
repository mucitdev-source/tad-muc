# PRD – TAD MUC: Perbaikan Bug Stabilitas, Akurasi Data & Kompatibilitas Windows

| Atribut | Nilai |
|---|---|
| **Repositori** | `https://github.com/mucitdev-source/tad-muc` |
| **Branch** | `muc-hardening` |
| **Commit Basis** | `e4719eb` (versi build `0.14.0-muc.3`) |
| **Tanggal** | 5 Desember 2026 |
| **Target Eksekutor** | Claude Code |
| **Dokumen Referensi** | `MUC-HARDENING.md`, `docs/PRD-excel-like.md` |

---

## 1. Ringkasan Eksekutif & Tujuan

Audit menyeluruh terhadap codebase `tad-muc` pada branch `muc-hardening` (`e4719eb`) menemukan **18 bug terverifikasi** (**5 P0**, **8 P1**, **5 P2**) yang memengaruhi fitur inti aplikasi: Export CSV/Parquet pada berkas `.duckdb`, pembukaan berkas `.tad` berukuran besar di Windows, stabilitas filter sidebar & popup header, akurasi query setelah konversi tipe kolom (`TRY_CAST`), manajemen jendela Electron, pelanggaran CSP pada hyperlink, race condition & memory leak di grid, serta beberapa edge case pada Windows path, histogram, dan parser angka/TSV.

**Tujuan PRD ini:**
1. Memperbaiki seluruh 18 bug agar aplikasi stabil, akurat, dan siap distribusi di Windows 10/11 tanpa regresi.
2. Menyediakan spesifikasi teknis per bug (berkas, baris, akar masalah, solusi, dan kriteria penerimaan) serta rencana eksekusi bertahap agar **Claude Code** dapat langsung mengeksekusi dan memverifikasi setiap fase secara mandiri.
3. Menjaga 100% kepatuhan terhadap seluruh kontrol keamanan pada `MUC-HARDENING.md` (H1–H30).

---

## 2. Batasan Keamanan & Aturan Wajib untuk Claude Code

Semua perubahan **WAJIB** mematuhi kontrol hardening berikut (`MUC-HARDENING.md` H1–H30):

1. **Isolasi Renderer & Preload (H17–H22):**
   - `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, dan `webSecurity: true` pada seluruh jendela (`appWindow.ts`, `quickStart.ts`) tidak boleh diubah.
   - Renderer tetap tidak memiliki akses ke `require`, `process`, atau `ipcRenderer` secara langsung; seluruh komunikasi melalui `window.tadApi` (`packages/tad-app/app/preload.js`).
2. **Aturan Kanal IPC (H18–H19):**
   - Jangan menambah kanal IPC baru kecuali **khusus `getOpenParams`** untuk perbaikan **BUG-02**.
   - Jika `getOpenParams` ditambahkan: wajib masuk allow-list `INVOKE_CHANNELS` di `packages/tad-app/app/preload.js`, wajib memanggil `assertTrustedSender(event, "getOpenParams")` di `packages/tad-app/app/main.ts` / `appWindow.ts`, dan wajib didokumentasikan di `MUC-HARDENING.md`.
3. **Validasi Query & Anti-SQL Injection (H6, H8, H9, H28):**
   - Tidak ada SQL mentah dari renderer atau berkas `.tad`. Semua query & filter wajib dibangun melalui AST `reltab` (`QueryExp`, `FilterExp`, `BinRelExp`, `UnaryRelExp`, `CastExp`) dan harus lolos `packages/reltab/src/queryValidation.ts`.
   - Operator `sql` mentah tetap ditolak oleh `queryValidation.ts` (`allowSqlQuery: false`).
   - Escape string literal di `DuckDBDialect.stringLiteral` tetap hanya menggandakan `'` dan menolak NUL (`\0`).
4. **Content Security Policy & XSS (H1, H3, H21):**
   - `packages/tad-app/html/index.html` dan `quickstart.html` tidak boleh melonggarkan CSP (`script-src 'self'` tanpa `'unsafe-inline'`/`'unsafe-eval'`).
   - Tidak boleh ada inline event handler HTML (`onclick=...`, `onerror=...`) dalam formatter sel (`TextFormatOptions.ts` — lihat BUG-12).
   - `urlsAsHyperlinks` tetap `false` secara bawaan dan dipaksa `false` saat memuat berkas `.tad` eksternal.
5. **Read-Only, Jaringan & Packaging (H4, H5, H10, H11, H14, H16, H23–H27):**
   - Berkas `.duckdb` tetap dibuka dengan `{ access_mode: "READ_ONLY" }`.
   - Ekstensi DuckDB (`autoinstall_known_extensions`, `autoload_known_extensions`), `initS3`, dan spell checker Chromium tetap nonaktif (nol koneksi keluar).
   - Export tetap mem-whitelist format (`csv`, `parquet`) dan kompresi Parquet, serta meminta konfirmasi native dialog bila path tidak dipilih dari tombol *Browse*.
   - `MAX_CLIPBOARD_CHARS` (`64 * 1024 * 1024`) tidak diubah.
   - Electron Fuses di `packages/tad-app/tools/afterPack.js` tetap aktif.
6. **Tanpa Dependensi npm Baru:** Gunakan pustaka yang sudah terpasang (`Blueprint 4`, `lodash`, `immutable`, `react`, `slickgrid-es6`, `fast-csv`, `he`, dll.).
7. **Verifikasi Wajib:** Setelah setiap fase, build seluruh paket terdampak dan jalankan `node tools/muc-security/validator-test.js` serta `node tools/muc-security/excel-like-test.js`.

---

## 3. Ringkasan Daftar Bug Terverifikasi

| ID | Prioritas | Area | Ringkasan Masalah | Berkas Utama |
|---|---|---|---|---|
| **BUG-01** | P0 | Export | Export CSV/Parquet gagal di `.duckdb`, risiko infinite loop, CSV terpotong/0 byte, crash stream error | `fileExport.ts`, `appWindow.ts`, `electronRenderMain.tsx` |
| **BUG-02** | P0 | CLI / `.tad` | File `.tad` besar gagal dibuka di Windows karena batas 32 KB `additionalArguments` | `appWindow.ts`, `preload.js`, `electronRenderMain.tsx` |
| **BUG-03** | P0 | Filter Sidebar | `IN ()` syntax error, crash `value.map`, reset state rusak, "(Pilih semua hasil pencarian)" rusak | `FilterEditorRow.tsx`, `FilterExp.ts`, `ValueChecklist.tsx` |
| **BUG-04** | P0 | SQL / Tipe Kolom | `extendQueryToSql`/`sortQueryToSql` bypass `TRY_CAST` (`passThrough`), race condition `setColumnType`, `openPaths` stale | `toSql.ts`, `actions.ts`, `columnTypes.ts` |
| **BUG-05** | P0 | Window Lifecycle | Mismatch `win.id` vs `webContents.id` akibat `openDevTools()`/`closeDevTools()`, memory leak `closed` | `appWindow.ts` |
| **BUG-06** | P1 | Filter Angka | `parseNumber` salah parsing format ribuan Inggris (`1,234.5` → `1.2345`) & `1.000.000` | `ColumnFilterPopup.tsx` |
| **BUG-07** | P1 | Filter Popup | `decodeColumnFilter` salah klasifikasi filter teks/tanggal sidebar → klik OK hapus filter; `shiftDate` tak validasi tanggal | `columnFilter.ts`, `ColumnFilterPopup.tsx` |
| **BUG-08** | P1 | Filter Teks SQL | Wildcard `%` dan `_` tidak di-escape pada `ILIKE` (`CONTAINS`/`BEGINS`/`ENDS`) | `FilterExp.ts` |
| **BUG-09** | P1 | RPC / Performa | Double pretty-print `JSON.stringify` (OOM/lambat), `limit=0` diabaikan, `instanceCache` teracuni saat error | `remote/server.ts` |
| **BUG-10** | P1 | Grid / Kolom `_` | Kolom data berawalan `_` dibuang Quick Copy, tak bisa difilter header, hilang saat reorder | `DataGrid.tsx` |
| **BUG-11** | P1 | Windows / FS | Path absolut Windows gagal di `getTargetPath`, ekstensi case-sensitive/multi-dot, `second-instance` cwd, `.sqlite` mati, traversal | `main.ts`, `appWindow.ts`, `reltab-fs.ts`, `package.json` |
| **BUG-12** | P1 | CSP / Grid | Inline `onclick='return false;'` melanggar CSP, `columnIndex(colId)` abaikan kolom index `0`, `.tad` bisa nyalakan hyperlink | `TextFormatOptions.ts`, `GridPane.tsx`, `DataGrid.tsx`, `ViewParams.ts` |
| **BUG-13** | P1 | Error Handling | Error query/open-file ditelan diam-diam; `Save As`/`Export`/`New Window` di window kosong hang/crash | `electronRenderMain.tsx`, `appWindow.ts` |
| **BUG-14** | P2 | State & Memory | Race condition `PivotRequester`, leak `createRoot` & `Slick.Grid`, `useLayoutEffect` stale, `args[0]`/`item` null crash | `PivotRequester.ts`, `DataGrid.tsx` |
| **BUG-15** | P2 | Filter UI & Paste | Paste sel multiline pecah, ringkasan filter pakai `SQLiteDialect`, `filterAnchor` stale, `setHistogramBrushFilter` bocor, `ValueChecklist` bugs | `columnFilter.ts`, `ValueChecklist.tsx`, `ColumnFilterPopup.tsx`, `Footer.tsx`, `FilterEditor.tsx`, `GridPane.tsx`, `actions.ts` |
| **BUG-16** | P2 | Quick Copy | Sub-detik timestamp terpotong, blob/object tak terformat, `onCopy` tak `preventDefault`, shortcut bocor ke dialog/popup | `tableCopy.ts`, `DataGrid.tsx` |
| **BUG-17** | P2 | Dialog UI | `ProgressBar` export tanpa `value` & tak reset, `ViewConfirmDialog` buang `viewParams` | `AppPane.tsx`, `actions.ts` |
| **BUG-18** | P2 | Misc Edge Cases | `aggtree` single replace, `histogram` collision/NaN, `reltab-duckdb` `DECIMAL(p, s)`/leak/reserved table, `FormatPanel`, `ColumnSelector`, `DataSourceSidebar`, `appMenu` shortcut duplikat | `aggtree.ts`, `histogram.ts`, `DataGrid.tsx`, `csvimport.ts`, `reltab-duckdb.ts`, `dialect.ts`, `FormatPanel.tsx`, `ColumnSelector.tsx`, `DataSourceSidebar.tsx`, `appMenu.ts` |

---

## 4. Spesifikasi Teknis Detail per Bug

### Prioritas P0 — Kritis

---

#### BUG-01: Export CSV & Parquet gagal pada file `.duckdb`, risiko infinite loop, file terpotong, dan crash aplikasi

- **Lokasi:**
  - `packages/tad-app/app/fileExport.ts` (baris 54, 68–76, 82–133)
  - `packages/tad-app/src/electronRenderMain.tsx` (baris 198–214)
  - `packages/tad-app/app/appWindow.ts` (baris 446–481)
- **Akar Masalah:**
  1. `fileExport.ts` memakai `reltab.getExportConnection()` untuk semua export (`exportParquet` L54, `exportCSV` L101). `getExportConnection()` hanya di-set oleh `reltab-fs` saat membuka `:memory:` (`packages/reltab-fs/src/reltab-fs.ts` L44). Saat pengguna membuka berkas `.duckdb` secara langsung tanpa membuka CSV terlebih dahulu, `getExportConnection()` bernilai `null` → `exportParquet` melempar TypeError (`Cannot read properties of null`), sedangkan `exportCSV` keluar diam-diam tanpa menutup progress dialog. Jika CSV dibuka dulu lalu pindah ke `.duckdb`, export memakai database `:memory:` yang salah sehingga tabel tidak ditemukan.
  2. `exportCSV` memakai `while (offset < filterRowCount)` (L116–127) tanpa keluar jika `res.rowData.length === 0`. Bila data berkurang atau `filterRowCount` tidak sinkron, loop berjalan selamanya (*infinite loop*).
  3. `exportCSV` tidak memiliki `try/catch` dan tidak memasang listener `error` pada `writableStream`. Jika file tujuan terkunci oleh Excel (sangat umum di Windows) atau direktori tidak dapat ditulisi, Node melempar error stream tak tertangkap → `uncaughtException` di `main.ts` menutup seluruh aplikasi (`app.quit()`).
  4. `csvStream.end()` dipanggil tanpa menunggu `writableStream` memancarkan event `"finish"`, lalu UI langsung diberi tahu selesai (`percentComplete: 1`), berisiko file CSV terpotong jika pengguna langsung membukanya.
  5. Jika `filterRowCount === 0`, loop tidak berjalan sama sekali sehingga `csvStream` tidak pernah menerima baris maupun header → berkas CSV tertulis 0 byte.
  6. Pada `exportParquet`, blok `catch` (L68–73) menampilkan error dan mengirim `close-export-progress-dialog`, tetapi eksekusi berlanjut ke L74 yang mengirim `export-progress: { percentComplete: 1 }`.
  7. Handler `ipcMain.on("export-file")` di `appWindow.ts` (L446–470) tidak membungkus `getFilterQuery`/`deserializeQueryReq`/`fileExport.exportFile` dengan `try/catch`, sehingga error memicu unhandled promise rejection dan progress dialog menggantung selamanya.
- **Solusi yang Diminta:**
  1. Di `electronRenderMain.tsx` listener `"request-serialize-filter-query"`, sertakan `sourceId: curState.viewState.dbc.sourceId` (dan tangani bila `viewState` atau `queryView` null — lihat BUG-13) di `queryObj`.
  2. Di `appWindow.ts` (`export-file` & `beginExport`), validasi `sourceId` (tolak jika `providerName` bukan `"localfs"` atau `"duckdb"`, dan pastikan `typeof resourceId === "string"`) lalu teruskan `sourceId` ke `fileExport.exportFile`. Di `fileExport.ts`, resolusi koneksi menggunakan `await reltab.getConnection(sourceId)` (cast ke `DbDataSource`), bukan `getExportConnection()`.
  3. Di `exportParquet`: tambahkan `return;` di akhir blok `catch`, serta tunggu / tutup progress dialog secara konsisten.
  4. Di `exportCSV`:
     - Bungkus seluruh fungsi dalam `try/catch`, tutup stream & kirim `close-export-progress-dialog` + `dialog.showErrorBox(...)` jika gagal.
     - Pasang handler `error` pada `writableStream` dan `csvStream`, dan tunggu promise yang resolve pada `writableStream.on("finish")` sebelum mengirim `percentComplete: 1`.
     - Jika `filterRowCount === 0`, tulis header kolom ke `csvStream` (misalnya via `csvStream.write(schema.columns.map(cid => [schema.displayName(cid), null]))` atau menulis baris header eksplisit) lalu `csvStream.end()` agar CSV kosong tetap memiliki header valid. (Catatan: pastikan `fast-csv` `headers: true` menghasilkan baris header tanpa menulis baris data dummy jika memakai `csv.format({ headers: schema.columns.map(cid => schema.displayName(cid)) })` ketika 0 baris, atau tulis header langsung).
     - Di dalam `while (offset < filterRowCount)`: tambahkan `if (res.rowData.length === 0) break;`.
  5. Bungkus handler `ipcMain.on("export-file")` dan `beginExport` dengan `try/catch` yang menutup `close-export-progress-dialog` dan menampilkan error yang informatif.
- **Kriteria Penerimaan:**
  - Export CSV dan Parquet dari berkas `.duckdb` (tanpa pernah membuka CSV sebelumnya) berhasil dan menghasilkan data yang benar.
  - Export saat berkas tujuan dikunci oleh proses lain menampilkan error box rapi, menutup progress dialog, dan aplikasi tidak crash.
  - Export 0 baris menghasilkan berkas CSV valid berisi baris header.
  - Progress dialog hanya menandakan selesai setelah file selesai ditulis ke disk (`finish`).

---

#### BUG-02: Membuka file `.tad` besar gagal di Windows karena batas command-line 32 KB (`additionalArguments`)

- **Lokasi:**
  - `packages/tad-app/app/appWindow.ts` (baris 79–120)
  - `packages/tad-app/app/preload.js` (baris 15–21, 61)
  - `packages/tad-app/src/electronRenderMain.tsx` (baris 177)
- **Akar Masalah:**
  `encodeFileOpenParams` membaca seluruh isi file `.tad` ke `openParams.fileContents` dan `appWindow.ts` L118 memasukkannya ke `webPreferences.additionalArguments: [`--tadOpenParams=${JSON.stringify(openParams)}`]`. Di Windows, batas panjang command-line `CreateProcessW` adalah 32.767 karakter. Berkas `.tad` yang menyimpan filter checklist multi-nilai (`IN` ratusan/ribuan akun) atau path panjang dapat dengan mudah melampaui 32 KB sehingga proses renderer gagal start atau argumen terpotong (`JSON.parse` crash di `preload.js`).
- **Solusi yang Diminta:**
  1. Di `packages/tad-app/app/appWindow.ts`: simpan `openParams` di `Map<number, OpenParams>` yang dikunci dengan `win.webContents.id` (`pendingOpenParams.set(win.webContents.id, openParams)`) sebelum `win.loadURL(targetUrl)`. Jangan lewatkan payload `.tad` melalui `additionalArguments`.
  2. Daftarkan handler IPC `ipcMain.handle("getOpenParams", (event) => ...)` (di `appWindow.ts` atau `main.ts`) yang:
     - Memanggil `assertTrustedSender(event, "getOpenParams")`.
     - Mengambil `openParams` milik `event.sender.id` dari `pendingOpenParams` (dan menghapusnya atau mempertahankannya hingga window ditutup agar reload aman; disarankan ambil & simpan hingga window `closed`).
  3. Di `packages/tad-app/app/preload.js`: tambahkan `"getOpenParams"` ke `INVOKE_CHANNELS`. Hapus pembacaan `--tadopenparams=` dari `process.argv` dan `contextBridge.exposeInMainWorld("openParams", ...)`.
  4. Di `packages/tad-app/src/electronRenderMain.tsx`: ambil `openParams` dengan `await tadApi.invoke("getOpenParams")` sebelum `openFromOpenParams(openParams, stateRef)`.
  5. Dokumentasikan penambahan kanal `getOpenParams` di `MUC-HARDENING.md`.
- **Kriteria Penerimaan:**
  - Berkas `.tad` berukuran >100 KB (mis. 2.000 nilai dalam filter `IN`) terbuka normal di Windows tanpa error command-line.
  - Pengirim non-Tad yang mencoba memanggil `getOpenParams` ditolak oleh `assertTrustedSender`.
  - Tidak ada lagi kebocoran `openParams` via `process.argv` renderer.

---

#### BUG-03: Sidebar Filter (`FilterEditorRow`) memicu SQL Syntax Error (`IN ()`), crash React (`value.map is not a function`), dan merusak "(Pilih semua hasil pencarian)"

- **Lokasi:**
  - `packages/tadviewer/src/components/FilterEditorRow.tsx` (baris 16–47, 112–151, 207–272)
  - `packages/reltab/src/FilterExp.ts` (baris 120–124)
  - `packages/tadviewer/src/components/ValueChecklist.tsx` (baris 279–282)
- **Akar Masalah:**
  1. `validRow` (L16–25) memeriksa `value != null`. Untuk operator `IN`/`NOTIN`, array kosong `[]` lolos sebagai `valid` (`[] != null === true`) → `BinRelExp.toSqlWhere` menghasilkan `"col" IN ()` / `"col" NOT IN ()` yang merupakan **SQL syntax error** di DuckDB.
  2. Di `FilterEditorRow.tsx` (L243–258), `ValueChecklist` dipasang untuk `in...`/`not in...` dengan `allMeansEverything={false}`, namun `onChange` hanya membaca `sel.toggled`. Ketika pengguna mengetik pencarian lalu mengklik **"(Pilih semua hasil pencarian)"** dan hasil melebihi 250 item (`hasMore === true`), `ValueChecklist` mengeluarkan `{ base: "none", toggled: Set(), containsText: effSearch }`. `FilterEditorRow` mengabaikan `containsText`, memetakan `sel.toggled` kosong → `[]` → memicu `IN ()` dan menghapus seluruh pilihan pengguna.
  3. `handleColumnSelect` (L112–119) memanggil `setOp(null); setValue(null);` tetapi di baris berikutnya memanggil `handleUpdate(nextColumnId, op, value)` menggunakan `op` dan `value` **lama** dari closure React! Jika kolom sebelumnya memakai operator teks (`CONTAINS`) dan kolom baru bertipe angka, filter invalid terbentuk dan dikirim.
  4. `handleOpSelect` (L121–126) tidak mereset `value` ketika berganti antara operator scalar (`EQ`/`CONTAINS`, bertipe `string`/`number`), unary (`ISNULL`/`NOTNULL`), dan list (`IN`/`NOTIN`, bertipe `Option[]`). Beralih dari `contains` ke `in...` saat `value` masih string `"abc"` langsung memicu crash React `TypeError: value.map is not a function` (atau `compVal.map` pada L224 / `mkRelExp` L38). Sebaliknya, beralih dari `in...` ke `contains` menghasilkan `ConstVal` berisi array untuk operator `CONTAINS`, yang ditolak oleh `queryValidation.ts` (`expected a string`).
  5. `handleNumericValueChange` (L135–146) menerima `NaN` dari Blueprint `NumericInput` ketika kotak input dikosongkan atau diisi karakter tidak valid; `NaN != null` lolos `validRow`, lalu ditolak `queryValidation.ts` (`Number.isFinite(v)` gagal).
- **Solusi yang Diminta:**
  1. Di `FilterEditorRow.tsx`:
     - Perbaiki `validRow`:
       - Jika `opIsUnary(op)`: `return true`.
       - Jika `op === "IN" || op === "NOTIN"`: `return Array.isArray(value) && value.length > 0`.
       - Jika kolom numerik: `return typeof value === "number" && Number.isFinite(value)`.
       - Selain itu (teks/tanggal scalar): `return typeof value === "string"` (atau `value != null && !Array.isArray(value)`).
     - Perbaiki `handleColumnSelect`: panggil `handleUpdate(nextColumnId, null, null)`.
     - Perbaiki `handleOpSelect`: jika berpindah ke unary → reset `nextValue = null`; jika berpindah ke/dari `IN`/`NOTIN` → reset `nextValue = (nextOp === "IN" || nextOp === "NOTIN") ? [] : null`; panggil `setValue(nextValue); handleUpdate(columnId, nextOp, nextValue);`.
     - Perbaiki `handleNumericValueChange`: cek `Number.isFinite(nextValue)` dan `nextValueAsString.trim() !== ""` — jika kosong/NaN, set `value` ke `null` dan panggil `handleUpdate(columnId, op, null)`.
     - Sinkronkan state lokal `FilterEditorRow` jika `relExp` prop berubah, atau pastikan `key` di `FilterEditor` selalu unik.
  2. Di `ValueChecklist.tsx` & `FilterEditorRow.tsx`: tambahkan prop opsional `allowContainsMode?: boolean` (default `true`, set `false` di `FilterEditorRow`) — saat `allowContainsMode === false` dan hasil pencarian > `PAGE_SIZE`, tombol "(Pilih semua hasil pencarian)" dapat memuat sisa hasil (mis. hingga batas aman seperti 5.000 nilai) atau dinonaktifkan dengan keterangan jelas agar tidak pernah menghasilkan `toggled` kosong yang memicu `IN ()`.
  3. Di `packages/reltab/src/FilterExp.ts` (`textOpToSqlWhere` L120–124): tambahkan pertahanan defensif jika `inVals.length === 0`: untuk `"IN"` kembalikan `"(1 = 0)"`, untuk `"NOTIN"` kembalikan `"(1 = 1)"` agar tidak pernah menghasilkan SQL syntax error `IN ()`.
- **Kriteria Penerimaan:**
  - Berpindah kolom atau berganti operator (mis. `contains` ↔ `in...` ↔ `is null`) di Filter Sidebar tidak pernah menyebabkan crash UI maupun `QueryValidationError`.
  - Mengosongkan input angka atau menghapus semua centang `in...` tidak pernah mengirim query `IN ()` atau `NaN` ke DuckDB.
  - Mengklik "(Pilih semua hasil pencarian)" di sidebar `in...` tidak menghapus pilihan menjadi kosong.

---

#### BUG-04: `extendQueryToSql` & `sortQueryToSql` melewati pengecekan `passThrough` setelah `TRY_CAST` + `setColumnType` race condition & `openPaths` stale

- **Lokasi:**
  - `packages/reltab/src/toSql.ts` (baris 239–245, 340–377, 401–455)
  - `packages/tadviewer/src/actions.ts` (baris 64–113)
  - `packages/tadviewer/src/columnTypes.ts` (baris 69–101)
- **Akar Masalah:**
  1. Pada commit `b6580a2`, `filterQueryToSql` diperbaiki dengan pengecekan `passThrough` agar `WHERE` tidak menguji kolom mentah sebelum `TRY_CAST`. Namun **`extendQueryToSql` (L416–433)** dan **`sortQueryToSql` (L355–361)** tidak memiliki pengecekan `passThrough`:
     - Saat histogram diaktifkan pada kolom teks yang di-override menjadi `INTEGER`/`DECIMAL` (mis. `"12"`, `"abc"`), `histogram.ts` menjalankan `baseQuery.extend("column", ...).extend("bin", ...cast(col(cid)...)...)`. `extendQueryToSql` menggabungkan `extend` tersebut ke `SELECT` yang sama dengan `TRY_CAST("col" AS BIGINT) AS "col"`. Di SQL/DuckDB, ekspresi `CAST("col" AS DOUBLE)` dalam daftar `SELECT` yang sama membaca kolom mentah `"col"` (`'abc'`), bukan hasil `TRY_CAST`, sehingga DuckDB melempar **`Conversion Error: Could not convert string 'abc' to DOUBLE`** dan seluruh histogram gagal!
     - Hal yang sama terjadi pada `aggtree.ts` L156 (`pathQuery.extend("_pivot", asString(col(pivotCol)))`) ketika kolom pivot di-override tipenya.
     - Pada `sortQueryToSql` (L355), `ORDER BY` disisipkan langsung ke `subSel` yang memiliki ekspresi `TRY_CAST(...) AS "col"`. Pada beberapa kasus alias/kolom tabel asal di SQL, DuckDB atau dialek lain bisa mengurutkan berdasarkan kolom mentah tabel alih-alih kolom hasil `TRY_CAST`.
  2. Di `actions.ts` (`setColumnType` L64–113): `resolveBaseQuery(...)` bersifat async. Jika pengguna mengganti tipe kolom A lalu segera mengganti tipe kolom B sebelum `resolveBaseQuery` pertama selesai, panggilan kedua membaca `st.viewState` lama sebelum `nextTypes` pertama masuk ke state, sehingga perubahan tipe kolom A tertimpa/hilang!
  3. `setColumnType` mereset `filterExp`, `aggMap`, dan `columnFormats` untuk kolom `cid`, tetapi **tidak membersihkan `openPaths`** jika `cid` adalah salah satu kolom pivot (`vpivots`). Nilai path lama (`_path0`) bisa tidak kompatibel dengan tipe baru (mis. string `'abc'` dibandingkan ke kolom baru bertipe `BIGINT` di `aggtree.ts` L129 → `Conversion Error`).
  4. Di `columnTypes.ts` L69: `TMP_PREFIX = "_tadtype_"` tidak memeriksa apakah `queryColumns` sudah mengandung kolom bernama `_tadtype_0`, yang akan menyebabkan kolisi/error pada `.extend()`.
- **Solusi yang Diminta:**
  1. Di `packages/reltab/src/toSql.ts`: ekstrak helper `isPassThroughSelect(sel: SQLSelectAST): boolean` (logika sama dengan `passThrough` di `filterQueryToSql`, yakni semua `selectCols` adalah `ColRef` tanpa `tblAlias` dan `as === undefined || as === colName`).
     - Di `extendQueryToSql`: hanya gabungkan ke `subSel` bila `(dialect.allowNonConstExtend || isConstExtendExp(colExp)) && sqsql.selectStmts.length === 1 && (isConstExtendExp(colExp) || isPassThroughSelect(subSel))`. Jika tidak `passThrough` (misal ada `TRY_CAST`), bungkus dalam subquery (`else` branch).
     - Di `sortQueryToSql`: tambahkan `&& isPassThroughSelect(subSel)` pada kondisi L355 agar sort setelah `TRY_CAST`/`extend` membungkus subquery dan pasti mengurutkan hasil ekspresi yang sudah di-cast.
  2. Di `packages/tadviewer/src/actions.ts` (`setColumnType`):
     - Serialisasikan atau hitung ulang `nextTypes` dari state terbaru di dalam updater / gunakan monotonic request counter atau antrean per `rawBaseQuery`, dan jika `nextTypes` berubah saat `resolveBaseQuery` berjalan, jalankan ulang atau batalkan hasil basi.
     - Jika `cur.viewParams.vpivots.includes(cid)`, reset `openPaths` ke `new PathTree()` (atau trim ke kedalaman sebelum `cid`).
  3. Di `packages/tadviewer/src/columnTypes.ts`: pilih `tmpPrefix` yang dijamin tidak ada di `queryColumns` (mis. tambahkan `_` sampai tidak bentrok).
- **Kriteria Penerimaan:**
  - Kolom teks berisi `"12"` dan `"abc"` yang diubah ke `DECIMAL`/`INTEGER` lalu dibuka histogramnya atau dijadikan pivot tidak memicu `Conversion Error` di DuckDB, dan `ORDER BY` mengurutkan nilai hasil `TRY_CAST`.
  - Mengubah tipe 2 kolom berturut-turut secara cepat mempertahankan kedua perubahan.
  - Mengubah tipe kolom yang sedang di-pivot dan memiliki sub-tree terbuka tidak memicu error query.

---

#### BUG-05: Ketidakcocokan `win.id` vs `event.sender.id` (`webContents.id`), DevTools open/close saat start, dan memory leak penutupan jendela

- **Lokasi:**
  - `packages/tad-app/app/appWindow.ts` (baris 33–73, 143–156, 259, 272, 387, 399)
- **Akar Masalah:**
  1. `markInitialized(event.sender.id)` (L72) mengisi `renderInitMap` menggunakan `event.sender.id` (yaitu **`webContents.id`**). Namun `runPostInit(win, ...)`, `openDialog`, dan `newWindow` memanggil `isInitialized(win.id)` yang memakai **`BrowserWindow.id`**.
  2. Lebih parah lagi, `create()` (L144–147) memanggil `win.webContents.openDevTools({ mode: "bottom" }); win.webContents.closeDevTools();` yang membuat sebuah `webContents` tambahan untuk DevTools! Akibatnya, untuk jendela ke-2 dan seterusnya, `win.id` dan `win.webContents.id` **tidak lagi sama**, sehingga `isInitialized(win.id)` selalu `false` / `undefined` dan `runPostInit` macet atau `openDialog` membuka jendela baru alih-alih menggunakan jendela aktif! Membuka dan menutup DevTools pada startup juga memperlambat start dan tidak diperlukan.
  3. Pada `win.on("closed")` (L150–156):
     - `if (idx)` salah untuk `idx === 0` (jendela pertama tidak pernah dihapus!).
     - `delete mainWindows[idx]` meninggalkan `undefined` (*sparse array*).
     - `renderInitMap`, `postInitMap`, dan `approvedExportPaths` tidak pernah dibersihkan saat jendela ditutup (memory leak).
- **Solusi yang Diminta:**
  1. Hapus `win.webContents.openDevTools(...)` dan `win.webContents.closeDevTools()` dari `create()` (L143–147).
  2. Gunakan `win.webContents.id` secara konsisten sebagai kunci untuk `renderInitMap` dan `postInitMap` (atau simpan keduanya berdasar `webContents.id` dan gunakan helper `getWebContentsId(win)`).
  3. Tangkap `const wcId = win.webContents.id;` sebelum jendela dihancurkan, dan di `win.on("closed")`:
     - Hapus dari `mainWindows` dengan `if (idx !== -1) mainWindows.splice(idx, 1);`.
     - Hapus entry `wcId` dari `renderInitMap`, `postInitMap`, `approvedExportPaths`, dan `pendingOpenParams` (dari BUG-02).
- **Kriteria Penerimaan:**
  - Membuka banyak jendela atau membuka berkas kedua lewat `File -> Open` di jendela yang sudah ada bekerja konsisten.
  - Membuka dan menutup banyak jendela tidak menyisakan `undefined` di `mainWindows` maupun entri yatim di map internal.

---

### Prioritas P1 — Tinggi

---

#### BUG-06: `parseNumber` di popup filter angka salah mem-parsing format ribuan Inggris (`1,234.5` → `1.2345`) dan ribuan tanpa desimal (`1.000.000`)

- **Lokasi:**
  - `packages/tadviewer/src/components/ColumnFilterPopup.tsx` (baris 73–84)
- **Akar Masalah:**
  Logika `parseNumber` saat ini:
  - Jika ada `.` dan `,`, semua `.` dihapus dan `,` diganti `.`. Input format internasional/Inggris seperti `"1,234.5"` (1234.5) diubah menjadi `"1,2345"`? Bukan: `.` dihapus menjadi `"1,2345"`, lalu `,` diganti `.` menjadi **`1.2345`** (salah 1000x lipat tanpa pesan error!).
  - Input `"1,234"` dianggap desimal `1.234`, sementara `"1.000.000"` memiliki dua titik sehingga `Number("1.000.000")` menghasilkan `NaN`.
- **Solusi yang Diminta:**
  Perbaiki `parseNumber` (ekspor dari `columnFilter.ts` agar dapat diuji unit test):
  1. Jika mengandung `.` dan `,`: pemisah yang muncul **paling kanan** adalah pemisah desimal, pemisah lainnya adalah pemisah ribuan dan dihapus (`"1,234.5"` → `1234.5`; `"1.234,5"` → `1234.5`). Validasi pola ribuan agar angka tidak valid seperti `"1,2.3"` ditolak (`null`).
  2. Jika hanya ada multiple `.` (mis. `"1.000.000"`): hapus semua `.` jika cocok dengan pola ribuan `^-?\d{1,3}(\.\d{3})+$`. Hal yang sama untuk multiple `,` (`"1,000,000"`).
  3. Jika hanya ada satu `.` atau satu `,`:
     - Satu `.` tetap dianggap desimal standar JS/SQL (`"12.5"` → `12.5`, `"1.234"` → `1.234`), atau satu `,` diganti `.` (`"12,5"` → `12.5`). Dokumentasikan perilaku di placeholder/tooltip bila perlu.
- **Kriteria Penerimaan:**
  - `parseNumber("1,234.5") === 1234.5`, `parseNumber("1.234,5") === 1234.5`, `parseNumber("1.000.000") === 1000000`, `parseNumber("1,000,000") === 1000000`, `parseNumber("-12,5") === -12.5`, `parseNumber("abc") === null`.

---

#### BUG-07: Dekoder filter kolom (`decodeColumnFilter`) salah mengklasifikasi filter sidebar & menghapus filter secara diam-diam

- **Lokasi:**
  - `packages/tadviewer/src/columnFilter.ts` (baris 162–168, 222–291)
  - `packages/tadviewer/src/components/ColumnFilterPopup.tsx` (baris 98–165, 328–338)
- **Akar Masalah:**
  1. `decodeColumnFilter` tidak mengetahui tipe kolom (`kind: "text" | "number" | "date" | "other"`). Akibatnya:
     - Filter sidebar `nama = 'Biaya'` (`EQ` pada kolom **teks**) didekode menjadi `{ kind: "range", op: "EQ", v1: "Biaya" }`. Di `ColumnFilterPopup` (yang merender checklist teks karena `kind === "text"`), `current.kind` bukan `"values"` dan bukan `"other"`, sehingga **peringatan tidak muncul**, `selectionFromState(current)` menganggap **semua nilai terpilih (`allSelected()`)**, dan jika pengguna mengklik **OK**, filter `nama = 'Biaya'` terhapus diam-diam!
     - Filter sidebar `tanggal = '2024-01-15'` (`EQ`) atau `tanggal <= '2024-01-31'` (`LE`) pada kolom **tanggal** didekode sebagai `kind: "range"` padahal UI-nya `"date"`, menyebabkan filter terhapus diam-diam jika klik OK.
     - Filter angka yang kebetulan cocok pola tanggal atau tanggal yang disimpan dari sidebar dengan format timestamp (`2024-01-15 00:00:00`) tidak didekode konsisten.
  2. Urutan operand terbalik tidak ditangani: `(c IS NULL OR c IN (...))`, `(c NOTNULL AND c NOTIN (...))`, atau `[LE, GE]` jatuh ke `"other"`.
  3. `DATE_RE` hanya memeriksa format `\d{4}-\d{2}-\d{2}` tanpa memeriksa validitas kalender; `shiftDate("2024-02-30", 1)` diam-diam bergeser menjadi `"2024-03-02"`.
- **Solusi yang Diminta:**
  1. Tambahkan validasi kalender riil di `isValidDateStr(d)` (pastikan `Date.UTC` round-trip kembali ke `YYYY-MM-DD` yang sama) sebelum melakukan `shiftDate` atau `dateRangeFilter`.
  2. Normalkan urutan operand di `decodeColumnFilter` (misal cek `[a, b]` maupun `[b, a]` untuk `(IN / NOTIN, ISNULL)`, `(NOTIN, NOTNULL)`, `(GE, LT)`, `(GE, LE)`).
  3. Terima parameter opsional `colKind?: "text" | "number" | "date" | "other"` di `decodeColumnFilter` (atau cocokkan di `ColumnFilterPopup`):
     - Untuk kolom `"text"`, `EQ`/`NEQ`/`GT`/`GE`/`LT`/`LE` dikembalikan sebagai `{ kind: "other", description }` (kecuali memang mau diperlakukan khusus; mengembalikan `"other"` memunculkan callout peringatan bahwa filter dibuat dari panel Filter dan OK akan menggantinya).
     - Untuk kolom `"date"`, `EQ` tidak disalahartikan sebagai `"range"` melainkan `"other"` (atau dipetakan ke `from: v, to: v` hanya jika bertipe `DATE` murni — `other` lebih aman untuk `TIMESTAMP`); sedangkan `GE`/`LT` yang bukan pola tanggal atau `LE` menjadi `"other"`.
     - Untuk kolom `"other"` (seperti `TIME` atau `BOOLEAN`), selain `ISNULL`/`NOTNULL` harus menjadi `"other"`.
     - Pastikan juga jika `current.kind === "other"`, `mode` default tetap aman atau tombol OK jelas menyatakan akan mengganti filter.
- **Kriteria Penerimaan:**
  - Membuka popup filter header pada kolom teks yang punya filter sidebar `= 'Biaya'`, atau kolom tanggal yang punya filter `= '2024-01-15'`, menampilkan callout peringatan `Kolom ini punya filter dari panel Filter...`.
  - `shiftDate("2024-02-30", 1)` ditolak / tidak menghasilkan tanggal melompat ke Maret.

---

#### BUG-08: Karakter wildcard `%` dan `_` tidak di-escape pada `ILIKE` (`CONTAINS`/`BEGINS`/`ENDS`)

- **Lokasi:**
  - `packages/reltab/src/FilterExp.ts` (baris 125–156)
- **Akar Masalah:**
  `textOpToSqlWhere` menyusun pola `ILIKE` dengan menggabungkan `"%" + rhsStr + "%"` langsung tanpa meng-escape karakter wildcard SQL `LIKE`/`ILIKE` (`%`, `_`, `\`). Jika pengguna mencari nilai `"100%"` atau `"A_B"` melalui kotak pencarian `ValueChecklist` atau Filter Sidebar (`contains`, `starts with`, `ends with`), `%` cocok dengan string apa saja dan `_` cocok dengan sembarang 1 karakter, sehingga daftar nilai dan hasil filter menampilkan baris yang salah.
- **Solusi yang Diminta:**
  1. Di `textOpToSqlWhere` (`packages/reltab/src/FilterExp.ts`), escape `rhsStr` sebelum membentuk pola `matchStr`:
     ```ts
     const escaped = rhsStr.replace(/[\\%_]/g, "\\$&");
     ```
     dan hasilkan `ILIKE ${sqlStringLiteral(dialect, matchStr)} ESCAPE '\\'` (untuk `DuckDBDialect` gunakan `ESCAPE '\'`, verifikasi terlebih dahulu perilaku `ESCAPE '\'` di `duckdb-async` yang terpasang).
     *(Catatan untuk Claude Code: cek kompatibilitas SQLite/dialek lain jika ada test unit reltab yang menguji snapshot SQL; pastikan semua test/snapshot tetap konsisten atau gunakan metode opsional pada `dialect` bila perlu, dengan `DuckDBDialect` selalu memakai `ESCAPE '\'`.)*
- **Kriteria Penerimaan:**
  - Pencarian `CONTAINS "100%"` hanya mengembalikan baris yang benar-benar mengandung `"100%"`, bukan seluruh baris.
  - Pencarian `CONTAINS "A_B"` tidak mencocokkan `"AXB"`.
  - Pencarian `CONTAINS "a\\b"` cocok dengan nilai yang mengandung backslash.

---

#### BUG-09: Double pretty-print `JSON.stringify` di `reltab` server (OOM/lambat), `limit=0` diabaikan, dan cache koneksi teracuni saat error

- **Lokasi:**
  - `packages/reltab/src/remote/server.ts` (baris 44–56, 209–235, 295–305)
- **Akar Masalah:**
  1. Di `dbConnEvalQuery` (L50–54), dibuat variabel `const qresStr = JSON.stringify(qres, ..., 2);` yang **tidak pernah dipakai**! Ini melakukan serialisasi JSON penuh secara sia-sia dan menggandakan konsumsi memori & waktu CPU pada setiap query (terutama saat Quick Copy 100k+ baris atau loading 1M baris).
  2. Di `simpleJSONHandler` (L300–304), seluruh payload IPC juga di-pretty-print dengan indentasi `2` (`JSON.stringify(resp, ..., 2)`), yang menggandakan ukuran string JSON di IPC untuk hasil query besar.
  3. Di `dbConnEvalQuery` (L44–45), `const offset = req.offset ? req.offset : undefined; const limit = req.limit ? req.limit : undefined;` — jika `limit === 0`, nilai `0` adalah *falsy* sehingga berubah menjadi `undefined` dan mengeksekusi **seluruh tabel tanpa LIMIT**.
  4. Di `getConnection` (L217–233), promise yang gagal tetap tersimpan di `instanceCache[key]`. Jika pembukaan berkas gagal sekali (mis. file sedang terkunci atau belum ada), percobaan ulang berikutnya akan selamanya mengembalikan promise yang reject.
- **Solusi yang Diminta:**
  1. Hapus `qresStr` yang tidak terpakai di `dbConnEvalQuery`.
  2. Hilangkan indentasi `, 2` pada `JSON.stringify` di `simpleJSONHandler` (gunakan compact JSON).
  3. Ubah L44–45 menjadi `const offset = req.offset ?? undefined;` dan `const limit = req.limit ?? undefined;`.
  4. Di `getConnection`, pasang `.catch((err) => { delete instanceCache[key]; throw err; })` pada `connPromise` agar kegagalan koneksi tidak meracuni cache.
- **Kriteria Penerimaan:**
  - `evalQuery(q, 0, 0)` menghasilkan query dengan `LIMIT 0` (mengembalikan 0 baris, bukan seluruh tabel).
  - Tidak ada `JSON.stringify` ganda di `dbConnEvalQuery` dan IPC payload berbentuk compact JSON.
  - Gagal membuka file yang terkunci lalu mencoba lagi setelah file dibuka kuncinya berhasil tanpa restart aplikasi.

---

#### BUG-10: Kolom data yang diawali `_` (mis. `_code`, `_amount`) dibuang oleh Quick Copy, tidak dapat difilter di header, dan hilang saat reorder

- **Lokasi:**
  - `packages/tadviewer/src/components/DataGrid.tsx` (baris 617, 803, 1069)
- **Akar Masalah:**
  `DataGrid.tsx` menggunakan `id.startsWith("_")` / `cid[0] !== "_"` untuk menyaring kolom internal SlickGrid/aggtree (`_id`, `_parentId`, `_pivot`, `_depth`, `_isLeaf`, `_isOpen`, `_isRoot`, `_path0`, `_sortVal_0_0`):
  - `onColumnsReordered` L617: `.filter((cid) => cid[0] !== "_")`
  - `copyColumnsOf` L803: `else if (!id.startsWith("_"))`
  - `headerFilterApiRef.filterState` L1069: `if (colId.startsWith("_")) return "none"`
  File CSV/Parquet di dunia nyata (terutama ekspor sistem akuntansi atau database) sering memiliki kolom bernama `_id_transaksi`, `_kode_akun`, `_amount`, dll. Kolom-kolom tersebut tidak bisa difilter dari header, hilang saat Quick Copy, dan tersembunyi saat user menggeser urutan kolom.
- **Solusi yang Diminta:**
  Buat fungsi helper `isInternalGridColumn(colId: string, schema?: reltab.Schema | null): boolean`:
  - Kembalikan `true` hanya untuk kolom sintetis internal SlickGrid/aggtree yang **tidak berasal dari `baseSchema`** (atau gunakan daftar eksplisit: `_id`, `_parentId`, `_pivot`, `_depth`, `_isLeaf`, `_isOpen`, `_isRoot`, serta pola `/^_path\d+$/` dan `/^_sortVal_\d+(_\d+)?$/`, dengan pengecekan `baseSchema?.columnMetadata[colId] == null` bila tersedia).
  - Teruskan `baseSchema` (atau `dataView.schema` minus kolom internal) ke `DataGrid` agar kolom user bernama `_kode` tetap bisa di-copy, difilter, dan di-reorder. *(Catatan: jika CSV asli punya kolom bernama `_id`, perlu perhatian ekstra karena SlickGrid memakai `_id` untuk `slickColMap["_id"]`, namun untuk semua nama seperti `_kode`, `_amount`, dll. pasti aman).*
- **Kriteria Penerimaan:**
  - CSV dengan kolom `_kode` dan `_nilai` tampil di Quick Copy dengan header & nilainya, menampilkan ikon filter header, dan tetap ada setelah drag-reorder kolom.

---

#### BUG-11: Bug kompatibilitas Windows (path absolut, ekstensi huruf besar, banyak titik di nama file, `second-instance`, `.sqlite` mati, path traversal)

- **Lokasi:**
  - `packages/tad-app/app/main.ts` (baris 250–291, 313–329, 430–432, 528–540)
  - `packages/tad-app/app/appWindow.ts` (baris 82, 178–187, 224–251)
  - `packages/reltab-fs/src/reltab-fs.ts` (baris 56–63, 132–136, 147–153, 179–180, 210–212)
  - `packages/tad-app/package.json` (baris 141–145)
- **Akar Masalah:**
  1. `getTargetPath` (`main.ts` L259) mengecek `!filePath.startsWith("/")` untuk menentukan apakah path bersifat relatif. Di Windows, path absolut seperti `C:\data\file.csv` atau `\\server\share\file.csv` tidak diawali `/`, sehingga ketika `--executed-from` diset, `path.join(srcDir, filePath)` menghasilkan path rusak `C:\cwd\C:\data\file.csv`.
  2. Event `second-instance` (`main.ts` L529–539) menerima `workingDirectory`, tetapi meneruskannya sebagai argumen ke `initApp(false)(commandLine, workingDirectory)` yang **mengabaikan parameter `workingDirectory`**. Jika instance kedua dijalankan dengan path relatif `tad laporan.csv` dari direktori berbeda, `options["executed-from"]` tidak terisi sehingga file gagal ditemukan.
  3. Di `process.defaultApp` (`main.ts` L317–327), loop `while (!argv[lastNonOptionIndex].startsWith("-") && lastNonOptionIndex > 0)` tidak mengecek `argv.length === 0` (`argv[-1]` akan crash saat dipanggil tanpa argumen).
  4. `openSrcFiles(options)` di `app.on("ready")` (L431) dipanggil tanpa `await` dan tanpa `.catch()`. Jika file CLI tidak ditemukan (`fsPromises.realpath` throw `ENOENT`), terjadi unhandled rejection dan aplikasi terbuka tanpa pesan error ke user.
  5. Pencocokan ekstensi bersifat case-sensitive dan rusak untuk file multi-dot:
     - `appWindow.ts` L82 & L179: `path.extname(targetPath) === ".tad"` / `".duckdb"` gagal untuk `REPORT.TAD` atau `DATA.DUCKDB` (umum di Windows).
     - `reltab-fs.ts` L56–63 (`extNameEx`): memakai `indexOf(".")` pertama! File seperti `laporan.2025.csv` dianggap berekstensi `.2025.csv` sehingga **hilang dari daftar direktori** di DataSourceSidebar! Dan `L180` (`path.extname(targetPath) === ".parquet"`) gagal untuk `.PARQUET`.
  6. `reltab-fs.ts` `getTargetPath` (L132–136) melakukan `path.join(this.rootPath, ...dsPath.path)` tanpa memvalidasi bahwa hasilnya tetap berada di dalam `this.rootPath` (traversal `..`). Selain itu, `isIPFSPath` masih meloloskan `s3://` dan `https://` ke DuckDB padahal `httpfs` sudah dimatikan (H5/H16).
  7. `.sqlite` sudah di-ignore saat bootstrap dan tidak diimpor di `main.ts`, tetapi `appWindow.ts` (`isDbFile`, `openDialog`) dan `package.json` (`fileAssociations`) masih mendaftarkan `.sqlite`. Membuka file `.sqlite` lewat UI akan melempar `"no registered DataSourceProvider for provider name 'sqlite'"`. Selain itu, di Windows dialog `filters` dengan `extensions: [..., "csv.gz", "tsv.gz"]` tidak selalu mengenali ekstensi dua bagian (`csv.gz`); perlu menyertakan `"gz"` atau penyesuaian filter dialog.
- **Solusi yang Diminta:**
  1. Di `main.ts`:
     - Ganti `!filePath.startsWith("/")` di `getTargetPath` dengan `!path.isAbsolute(filePath)`.
     - Gunakan `workingDirectory` sebagai fallback `executed-from` saat `workingDirectory` tidak null (`!options["executed-from"] && workingDirectory`).
     - Tambahkan guard `if (argv.length > 0)` sebelum indexing `argv` di blok `process.defaultApp`.
     - Bungkus pemanggilan `await openSrcFiles(options)` dengan `try/catch` yang memanggil `errorDialog("Error opening file", ...)` jika file gagal dibuka.
  2. Di `appWindow.ts` & `reltab-fs.ts`:
     - Gunakan `path.extname(targetPath).toLowerCase()` untuk `.tad`, `.duckdb`, `.parquet`.
     - Di `reltab-fs.ts`, ganti `extNameEx` dengan pengecekan suffix case-insensitive terhadap daftar ekstensi (`.csv.gz`, `.tsv.gz`, `.csv`, `.tsv`, `.parquet`), sehingga `laporan.2025.csv` dan `LAPORAN.2025.CSV.GZ` tampil di daftar folder.
     - Validasi path containment di `FSDriver.getTargetPath` (resolusi `path.resolve` dan pastikan berada di dalam `path.resolve(this.rootPath)`).
     - Tolak `s3://` dan `https://` secara eksplisit di `reltab-fs.ts` dengan pesan jelas bahwa sumber jaringan dinonaktifkan pada build MUC.
  3. Hapus `"sqlite"` dari `isDbFile`, `openDialog` filter, dan `package.json` `fileAssociations`; tambahkan `"gz"` ke filter `openDialog` di `appWindow.ts`.
- **Kriteria Penerimaan:**
  - `C:\Users\...\data.csv`, `\\server\share\data.csv`, `laporan.2025.csv`, dan `DATA.PARQUET` terbuka normal di Windows baik lewat CLI, second-instance, maupun DataSourceSidebar.
  - Membuka path CLI yang tidak ada menampilkan `errorDialog` yang jelas.
  - Traversal `..` pada `FSDriver.getTargetPath` ditolak.

---

#### BUG-12: Pelanggaran CSP di `TextFormatOptions` (`onclick='return false;'`), bug kolom index `0` (`GridPane` & `DataGrid`), dan `.tad` bisa mengaktifkan ulang hyperlink

- **Lokasi:**
  - `packages/tadviewer/src/TextFormatOptions.ts` (baris 21–23, 92–97)
  - `packages/tadviewer/src/components/GridPane.tsx` (baris 169)
  - `packages/tadviewer/src/components/DataGrid.tsx` (baris 129, 601–609)
  - `packages/tadviewer/src/ViewParams.ts` (baris 27–42, 288–317)
- **Akar Masalah:**
  1. `TextFormatOptions.getFormatter()` (L96) menghasilkan `<a href="${escVal}" onclick='return false;'>${escVal}</a>`. Ketika `urlsAsHyperlinks` diaktifkan oleh user di Format Panel, atribut inline `onclick='return false;'` **diblokir oleh CSP `script-src 'self'`** (`index.html`), menghasilkan pesan pelanggaran CSP di console dan **tidak membatalkan navigasi default `<a href>`** (beruntung masih tertahan oleh `will-navigate` di `main.ts`, tetapi melanggar CSP dan memicu warning keamanan).
  2. Di `GridPane.tsx` L169 dan `DataGrid.tsx` L129: `if (dataView?.schema.columnIndex(columnId))` / `if (schema.columnIndex(cnm))` memeriksa truthiness angka! Untuk **kolom pertama pada tabel (index `0`)**, `columnIndex` mengembalikan `0` yang bernilai *falsy*! Akibatnya:
     - `DataGrid.tsx` L129 tidak memakai formatter kolom untuk mengukur lebar kolom pertama (`colWidths`), yang bahkan bisa crash `val.toString()` jika `cellVal` punya formatter khusus.
     - `GridPane.tsx` L169 tidak pernah menjalankan `getClickHandler` untuk kolom pertama (index `0`), sehingga klik hyperlink pada kolom pertama tidak bekerja.
  3. Di `ViewParams.ts` (`deserialize` L300–308): berkas `.tad` dari pihak luar dapat menyimpan `urlsAsHyperlinks: true` di `defaultFormats.string` atau `columnFormats`. Saat berkas `.tad` itu dibuka, ia diam-diam mengaktifkan kembali hyperlink tanpa persetujuan user (melemahkan H1).
- **Solusi yang Diminta:**
  1. Di `TextFormatOptions.ts`: hapus `onclick='return false;'` (dan dead code `window.tadLinkNOP`) dari HTML `<a>` — cukup `<a href="${escVal}" class="tad-cell-link">${escVal}</a>` (atau tanpa `href` jika dibuka via `openURL`, namun jika mempertahankan `href` untuk gaya link, pasang event listener di `DataGrid.tsx` pada container grid untuk menangkap klik `a.tad-cell-link` dan memanggil `ev.preventDefault()` tanpa inline JS).
  2. Di `GridPane.tsx` L169 dan `DataGrid.tsx` L129: ubah menjadi `schema.columnIndex(colId) !== undefined` (atau `!= null`).
  3. Di `ViewParams.ts`: saat `ViewParams.deserialize()` memproses `.tad`, paksa `urlsAsHyperlinks: false` pada `defaultFormats.string` dan setiap `TextFormatOptions` dalam `columnFormats` (atau beri komentar jelas bahwa hyperlink selalu reset ke mati saat memuat workspace eksternal).
- **Kriteria Penerimaan:**
  - Mengaktifkan "Render URLs as Hyperlinks" pada kolom ke-1 (index 0) maupun kolom lainnya bekerja saat diklik dan tidak menimbulkan error CSP di console DevTools.
  - Lebar kolom index 0 dihitung menggunakan formatter kolomnya.
  - Membuka file `.tad` yang memiliki `"urlsAsHyperlinks": true` tetap menonaktifkan hyperlink secara default.

---

#### BUG-13: Error query dan buka file ditelan diam-diam + crash/hang saat `Save As` / `Export` / `New Window` pada jendela kosong

- **Lokasi:**
  - `packages/tad-app/src/electronRenderMain.tsx` (baris 175, 180–214, 238–241)
  - `packages/tad-app/app/appWindow.ts` (baris 269–280, 300–363, 476–481)
- **Akar Masalah:**
  1. `pivotRequester = new PivotRequester(stateRef);` (`electronRenderMain.tsx` L175) tidak memberikan argumen `errorCallback`. Ketika query gagal di DuckDB (mis. `QueryValidationError`, file korup, atau kehabisan memori), `PivotRequester` hanya memanggil `console.error`, sementara aplikasi tampak membeku/kosong tanpa pemberitahuan ke pengguna.
  2. Listener `"open-file"` (L238–241) memanggil `openFromOpenParams(openParams, stateRef)` tanpa `await` atau `.catch()`. Jika user membuka file CSV/Parquet yang rusak lewat `File -> Open`, error ditelan sebagai unhandled rejection.
  3. Jika pengguna memilih **File → Save As...**, **File → Export...**, atau **File → New Tad Window** ketika jendela masih kosong (`curState.viewState == null` atau `queryView == null`):
     - `request-serialize-app-state` L184 membaca `const { dsPath } = viewState;` → **TypeError crash** di renderer, dan Promise `getAppState` di main process **menggantung selamanya** (tidak pernah resolve maupun reject, leak entry di `pendingStateRequests`).
     - `request-serialize-filter-query` L202 membaca `curState.viewState.baseQuery` & `queryView!.filterRowCount` → **TypeError crash** dan `beginExport` / `export-file` menggantung selamanya.
- **Solusi yang Diminta:**
  1. Di `electronRenderMain.tsx`:
     - Berikan `errorCallback` ke `new PivotRequester(stateRef, (err) => { remoteErrorDialog("Query Error", err.message, false); })`.
     - Tambahkan `.catch((err) => remoteErrorDialog("Error Opening File", err?.message ?? String(err), false))` pada `openFromOpenParams` di listener `"open-file"`.
     - Di `"request-serialize-app-state"`: jika `viewState == null`, kirim `contents: null` (jangan throw).
     - Di `"request-serialize-filter-query"`: jika `viewState == null` atau `viewState.queryView == null`, kirim `contents: null`.
  2. Di `appWindow.ts`:
     - Tambahkan timeout (mis. 10 detik) pada `getAppState` / `getFilterQuery` dan bersihkan entry `pendingStateRequests` jika window ditutup (`win.on("closed")`) sebelum merespons.
     - Di `newWindow`, `saveAsDialog`, `beginExport`, dan `export-file`: periksa bila hasil `getAppState`/`getFilterQuery` adalah `null`, batalkan operasi dengan rapi (tampilkan pesan info/peringatan atau buka jendela kosong untuk `newWindow`).
- **Kriteria Penerimaan:**
  - Menekan `Save As`, `Export`, atau `New Window` pada jendela tanpa data tidak menyebabkan crash atau memory leak di `pendingStateRequests`.
  - Membuka CSV rusak via `File -> Open` atau kegagalan query menampilkan dialog error non-fatal yang jelas.

---

### Prioritas P2 — Menengah

---

#### BUG-14: Race condition `PivotRequester` + memory leak `ReactDOM.createRoot` / `Slick.Grid` & stale `useLayoutEffect` di `DataGrid`

- **Lokasi:**
  - `packages/tadviewer/src/PivotRequester.ts` (baris 349–521)
  - `packages/tadviewer/src/components/DataGrid.tsx` (baris 424–460, 535–553, 601–609, 748, 1117–1145)
- **Akar Masalah:**
  1. `PivotRequester` tidak melacak urutan permintaan (`requestSeq`). Jika user mengubah filter lalu langsung mengubah sort/pivot sebelum query pertama selesai, query pertama yang lebih lambat selesai belakangan dan **menimpa `currentQueryView` serta `dataView` dengan data basi**. Selain itu di L491–495, `nextAppState` diambil dari `appState` sebelum `oneref.update`, berpotensi menimpa mutasi `stateRef` sinkron lain (seharusnya mutasi di dalam callback `oneref.update(stateRef, (cur) => cur.updateIn(...))`). Dan `dreq.then(...)` di L372 tidak memiliki `.catch(...)`.
  2. Di `DataGrid.tsx`:
     - `onHeaderRowCellRendered` (L540) memanggil `ReactDOM.createRoot(node)` setiap kali header row di-render tanpa pernah memanggil `root.unmount()` ketika grid di-update/recreate/unmount → memory leak & warning React.
     - `useLayoutEffect` (L1117–1145) hanya ber-dependensi pada `[dataView, gridState, showColumnHistograms]`. Perubahan `filteredColumnIds` (ikon corong filter di header tidak langsung berubah biru jika hanya filter berubah sebelum `dataView` baru datang, atau jika `dataView` sama), `displayColumns`, `sortKey`, `isPivoted`, atau `histoMap` dapat tertinggal, dan ketika grid dibuat ulang (toggle histogram), `gridState.grid.destroy()` tidak dipanggil serta `grid.onClick` / `document` / debounce timers tidak dibersihkan saat unmount.
     - `colWidthsMap` dihitung sekali saat `createGridState` (L748) dan tidak pernah diperbarui ketika berganti file/tabel pada jendela yang sama (`File -> Open` atau `DataSourceSidebar`), menyebabkan kolom baru tidak punya lebar di `colWidthsMap` atau mewarisi lebar kolom file sebelumnya.
     - `selectionModel.onSelectedRangesChanged` (L425) langsung mendestrukturisasi `args[0]` padahal SlickGrid dapat mengirim `args` kosong saat selection di-clear (`args.length === 0`).
     - `handleGridClick` (L606–608) membaca `item[col.id]` tanpa cek `item == null` atau `col == null`.
- **Solusi yang Diminta:**
  1. Di `PivotRequester.ts`: tambahkan `querySeq` dan `dataSeq` (atau `activeSeq`); abaikan hasil `then`/`catch` yang tidak cocok dengan `seq` terbaru; bungkus `loadingTimer` update di dalam callback `oneref.update(stateRef, (cur) => ...)`; tambahkan `.catch` pada `sendDataRequest`.
  2. Di `DataGrid.tsx`:
     - Simpan `Map<HTMLElement, ReactDOM.Root>` untuk histogram header cells; unmount root lama sebelum membuat yang baru atau saat `grid.destroy()` / komponen unmount.
     - Panggil `grid.destroy()` dan `updateViewportDebounced.cancel()` saat grid dibuat ulang atau komponen unmount.
     - Deteksi perubahan himpunan kolom (`dataView.schema.columns`) di `updateGrid` untuk menghitung ulang lebar kolom baru (atau reset `colWidthsMap` saat skema berubah).
     - Pastikan `useLayoutEffect` menyertakan dependensi yang relevan atau men-trigger update kolom/header saat `filteredColumnIds`, `displayColumns`, `sortKey`, `isPivoted`, `showHiddenColumns`, `histoMap` berubah.
     - Guard `if (!args || args.length === 0) return;` di `onSelectedRangesChanged`, dan `if (!col || !item) return;` di `handleGridClick`.
- **Kriteria Penerimaan:**
  - Mengubah filter cepat berulang kali selalu menampilkan hasil kondisi terakhir.
  - Membuka file lain di jendela yang sama langsung menyesuaikan lebar semua kolom baru.
  - Toggle histogram berkali-kali tidak menimbulkan warning React maupun kebocoran DOM/root.

---

#### BUG-15: Edge cases `ValueChecklist`, `parsePastedValues`, `ColumnFilterPopup`, ringkasan filter dialek SQLite, dan `setHistogramBrushFilter`

- **Lokasi:**
  - `packages/tadviewer/src/components/ValueChecklist.tsx` (baris 157–160, 219–224, 291–301, 303–306)
  - `packages/tadviewer/src/columnFilter.ts` (baris 217–220, 300–320, 329–350)
  - `packages/tadviewer/src/components/ColumnFilterPopup.tsx` (baris 160–164, 288–305)
  - `packages/tadviewer/src/components/Footer.tsx` (baris 69)
  - `packages/tadviewer/src/components/FilterEditor.tsx` (baris 95)
  - `packages/tadviewer/src/components/GridPane.tsx` (baris 207–241)
  - `packages/tadviewer/src/actions.ts` (baris 659–667)
- **Akar Masalah:**
  1. Di `ValueChecklist.tsx` (`toggleValue` L219–224): jika sebelumnya user mengklik "(Pilih semua hasil pencarian)" saat `hasMore === true` (sehingga `selection.containsText` aktif dan `base === "none"`, `toggled` kosong), lalu user mencentang/hapus centang satu item individual, `toggleValue` hanya menghapus `containsText: undefined` dan membalik satu item itu — sehingga seluruh hasil pencarian lain tiba-tiba hilang!
  2. Di `columnFilter.ts` (`parsePastedValues` L300–320): `.split(/\r\n|\n|\r/)` dilakukan **sebelum** menangani sel Excel yang diapit tanda kutip ganda dan berisi line break (mis. `"PT Maju\nJaya"`). Akibatnya satu nilai terpecah menjadi dua nilai rusak (`'"PT Maju'` dan `'Jaya"'`). Selain itu, `distinctValuesQuery` L347 memakai nama kolom tetap `"_tadValCount"` yang bentrok jika kolom yang difilter bernama `"_tadValCount"`.
  3. Di `Footer.tsx` L69, `FilterEditor.tsx` L95, dan `columnFilter.ts` `describeSubExps` L219: ringkasan filter memakai `getDefaultDialect()` (yaitu **`SQLiteDialect`**), yang menampilkan tanda kutip ganda/backslash dengan aturan SQLite, bukan aturan DuckDB (`DuckDBDialect`).
  4. Di `GridPane.tsx` L207–241: `filterAnchor` tidak ditutup otomatis ketika user membuka berkas baru atau mengganti tipe kolom (`baseQuery`/`baseSchema` berubah), sehingga popup tetap terbuka dengan query/skema lama.
  5. Di `ColumnFilterPopup.tsx`: saat `dateFrom > dateTo`, tombol OK disabled tanpa pesan error visual yang menjelaskan bahwa tanggal "Dari" melebihi "Sampai"; input tanggal juga tidak merespons tombol `Enter` untuk konfirmasi.
  6. Di `actions.ts` (`setHistogramBrushFilter` L659–667): hanya memeriksa `subExp.expType === "BinRelExp"`, sehingga kondisi `FilterExp` bersarang pada kolom yang sama (dibuat dari popup filter header, mis. `(c IN (...) OR c IS NULL)`) tidak ikut dibersihkan saat brush histogram digeser.
- **Solusi yang Diminta:**
  1. Di `ValueChecklist.tsx`: saat `selection.containsText != null` dan user memanggil `toggleValue(v)`, materialisasikan item yang sedang tercentang (jika `!hasMore` gunakan `items`, atau ubah ke seleksi individual yang eksplisit / nonaktifkan checkbox item individual saat mode `containsText` dengan penjelasan ringkas agar tidak kehilangan pilihan diam-diam).
  2. Di `columnFilter.ts`: tulis ulang `parsePastedValues` menggunakan state-machine karakter (mirip `parseTsv` di `excel-like-test.js`) agar sel berkutip dengan `\n`/`\r\n` di dalamnya tetap utuh sebagai satu nilai; gunakan nama kolom count unik yang tidak bentrok dengan `colId` (mis. `colId === "_tadValCount" ? "_tadValCount_1" : "_tadValCount"`).
  3. Gunakan `reltab.DuckDBDialect` untuk ringkasan filter di `Footer.tsx`, `FilterEditor.tsx`, dan `describeSubExps`.
  4. Di `GridPane.tsx`: tambahkan `useEffect` untuk mereset `setFilterAnchor(null)` ketika `viewState.baseQuery` atau `viewState.baseSchema` berubah.
  5. Di `ColumnFilterPopup.tsx`: tampilkan keterangan/callout kecil jika `dateFrom > dateTo`, dan tambahkan `onKeyDown={(e) => e.key === "Enter" && handleOk()}` pada input tanggal.
  6. Di `actions.ts` (`setHistogramBrushFilter`): gunakan `subExpColumn(subExp) !== colId` agar konsisten membersihkan kondisi kolom dari filter header maupun sidebar.
- **Kriteria Penerimaan:**
  - Paste dari Excel sel yang mengandung baris baru (`"Baris 1\nBaris 2"`) dianggap 1 nilai `"Baris 1\nBaris 2"`.
  - Mengubah tipe kolom atau membuka berkas baru menutup popup filter yang sedang terbuka.
  - Ringkasan filter menampilkan string literal sesuai DuckDB.

---

#### BUG-16: Edge cases Quick Copy (`rawCellText`, `onCopy`, `Ctrl+Shift+C`, 0 baris, satuan batas karakter)

- **Lokasi:**
  - `packages/tadviewer/src/tableCopy.ts` (baris 55–88)
  - `packages/tadviewer/src/components/DataGrid.tsx` (baris 911–953, 1081–1115, 1196–1199)
- **Akar Masalah:**
  1. `rawCellText` (`tableCopy.ts` L75–76) membuang fraksi milidetik/mikrodetik pada timestamp (`"2024-01-31T08:15:00.500Z"` menjadi `"2024-01-31 08:15:00"`), dan jatuh ke `String(val)` (`"[object Object]"`) untuk objek/Uint8Array/BLOB.
  2. Di `DataGrid.tsx`:
     - `onCopy` (L1081–1087) memanggil `copyApiRef.current.copySelection()`, tetapi **tidak memanggil `e.preventDefault()`**, sehingga browser/Electron dapat melakukan aksi copy bawaan atau memicu `CellCopyManager` bersamaan.
     - `onKeyDown` untuk `Ctrl+Shift+C` hanya mengecek `isEditableTarget(e.target)` — jika sebuah dialog modal (`Export`, `tooBigDialog`) atau `ColumnFilterPopup` sedang terbuka dan fokus bukan di `<input>`, `Ctrl+Shift+C` tetap menyalin tabel di latar belakang.
     - Jika tabel hasil filter memiliki **0 baris**, `runCopy` keluar di L933 (`if (columns.length === 0 || nRows <= 0) return;`) tanpa notifikasi apa pun saat user menekan tombol pojok kiri atas atau `Ctrl+Shift+C`.
     - `tooBigDialog` (L1196–1199) membagi `estimatedChars` dengan `1e6` (desimal, menampilkan ~67 juta) sementara batas `CLIPBOARD_MAX_CHARS / (1024 * 1024)` menampilkan `64 juta karakter` (biner = 67.108.864), sehingga pengguna bisa melihat pesan membingungkan *"Perkiraan ukuran 67 juta karakter, melebihi batas 64 juta karakter"* bahkan jika ukuran di antara 64M dan 67.1M.
- **Solusi yang Diminta:**
  1. Di `tableCopy.ts` (`rawCellText`):
     - Tangkap sub-detik `(\.\d+)` dari `ISO_TS_RE`: jika ada bagian pecahan non-nol (mis. `.500`), pertahankan `d + " " + t + frac`.
     - Jika `columnType?.stringRender` tersedia untuk `blob`/`Uint8Array` atau jika `typeof val === "object"`, gunakan `columnType.stringRender(val)` atau `JSON.stringify` (dengan replacer `bigint`) alih-alih `"[object Object]"`.
  2. Di `DataGrid.tsx`:
     - Panggil `e.preventDefault()` di `onCopy` saat `copySelection()` dijalankan.
     - Abaikan `Ctrl+Shift+C` / `onCopy` jika fokus berada di dalam `.bp4-dialog`, `.tad-column-filter-popup`, atau `.bp4-popover2`.
     - Saat `copyTable()` dipanggil pada 0 baris, salin header kolom saja (atau tampilkan toast `"Tidak ada baris untuk disalin"` secara jelas; menyalin header dengan toast `"0 baris × N kolom disalin"` konsisten dengan perilaku Excel).
     - Samakan pembagi di `tooBigDialog`: gunakan `1024 * 1024` (`MiB` / `juta karakter (MiB)`) atau `Math.floor` yang konsisten untuk kedua angka.
- **Kriteria Penerimaan:**
  - Timestamp `2024-01-31T08:15:00.250Z` tersalin sebagai `2024-01-31 08:15:00.250`.
  - Nilai BLOB tidak tersalin sebagai `[object Object]`.
  - Menekan `Ctrl+Shift+C` saat dialog Export terbuka tidak menjalankan Quick Copy.

---

#### BUG-17: Bug Export Progress Dialog (`ProgressBar` tanpa `value`, `exportPercent` tidak direset) dan hilangnya `viewParams` di `ViewConfirmDialog`

- **Lokasi:**
  - `packages/tadviewer/src/components/AppPane.tsx` (baris 78–82, 107, 149)
  - `packages/tadviewer/src/actions.ts` (baris 296–308, 582–595)
  - `packages/tadviewer/src/AppState.ts`
- **Akar Masalah:**
  1. `ExportProgressDialog` (`AppPane.tsx` L149) merender `<ProgressBar stripes={isBusy} />` tanpa prop `value={exportPercent}`, sehingga progress bar selalu penuh 100% sejak awal. Selain itu, `setExportProgressDialogOpen` (`actions.ts` L582–595) tidak mereset `exportPercent` ke `0`, sehingga pada export kedua dalam sesi yang sama, `exportPercent` langsung `1` (`isBusy === false` dan tombol OK aktif sebelum selesai!).
  2. Saat user memiliki perubahan view lalu membuka berkas `.tad` atau tabel lain (`actions.ts` L299–300), `openDataSourcePath` membuka `ViewConfirmDialog` dengan `setViewConfirmDialogOpen(true, path, stateRef)` dan **membuang argumen `viewParams`**. Ketika user mengklik **"Replace Current View"** (`AppPane.tsx` L78–82), `replaceCurrentView` dipanggil tanpa `viewParams`, sehingga konfigurasi pivot/filter dari file `.tad` yang dibuka hilang! Juga tombol Replace tidak menyalakan `startAppLoadingTimer` maupun error handling.
- **Solusi yang Diminta:**
  1. Di `actions.ts` (`setExportProgressDialogOpen`): saat `openState === true`, reset `exportPercent` ke `0`.
  2. Di `AppPane.tsx`: oper `value={exportPercent}` ke `<ProgressBar value={exportPercent} stripes={isBusy} animate={isBusy} />`.
  3. Di `AppState.ts`, `actions.ts`, dan `AppPane.tsx`: tambahkan `viewConfirmViewParams: ViewParams | null` di `AppState` (di-set saat `setViewConfirmDialogOpen`), dan teruskan ke `replaceCurrentView` saat pengguna memilih *"Replace Current View"* (dibungkus `startAppLoadingTimer` / `stopAppLoadingTimer` + `try/catch`). Untuk *"Open in New Window"*, periksa juga agar jika membuka `.tad` baru tersedia konteksnya (atau dokumentasikan).
- **Kriteria Penerimaan:**
  - Export ke-1 dan ke-2 berturut-turut menampilkan `ProgressBar` mulai dari 0% hingga 100% dan tombol `OK` nonaktif selama proses berjalan.
  - Membuka file `.tad` saat jendela aktif sudah dimodifikasi lalu memilih *"Replace Current View"* menerapkan `viewParams` dari file `.tad` tersebut.

---

#### BUG-18: Edge cases `aggtree`, `histogram`, `reltab-duckdb`, `FormatPanel`, `ColumnSelector`, `DataSourceSidebar`, dan `appMenu`

- **Lokasi & Detail:**
  1. **`packages/aggtree/src/aggtree.ts` (L34):** `simpleStringEncode` memakai `str.replace("%", "%25").replace("#", "%23")` (non-global). Hanya kemunculan **pertama** `%` dan `#` yang di-encode; jika nilai pivot punya dua `#` (mis. `"A#B#C"`), `decodePath` memecahnya menjadi 2 segmen path sehingga tree pivot rusak. → Ganti dengan `str.replace(/%/g, "%25").replace(/#/g, "%23")`.
  2. **`packages/reltab/src/histogram.ts` (L21–28, L68–89, L132–135) & `DataGrid.tsx` (`round` L259–265):**
     - `columnHistogramQuery` menambahkan kolom `"column"`, `"bin"`, `"binCount"` tanpa prefix internal; jika tabel punya kolom bernama `column`, `bin`, atau `binCount`, query histogram gagal atau bertabrakan. → Gunakan nama unik seperti `_tad_hist_col`, `_tad_hist_bin`, `_tad_hist_cnt`.
     - Jika semua nilai kolom `NULL` (`valuesCount <= 0`), `thresholdSturges(0)` mengembalikan nilai invalid/negatif → tambah guard `if (valuesCount <= 0) return null`.
     - Di `getNumericColumnHistogramData`, `row.bin` dapat berupa `null` (untuk baris `NULL` pada kolom numerik) atau sedikit melampaui `numBins - 1` karena floating point → lewati jika `bin == null || !Number.isFinite(Number(bin))`, dan clamp ke `[0, numBins - 1]`.
     - `round(value, decimals)` di `DataGrid.tsx` L259 memakai trik string `value.toString() + "e" + decimals` yang mengembalikan **`NaN`** untuk angka notasi ilmiah seperti `1e-7`! → Ganti dengan `Number(value.toFixed(decimals))`.
  3. **`packages/reltab-duckdb/src/reltab-duckdb.ts` (L148, L307), `csvimport.ts` (L42–54, L66, L122), & `packages/reltab/src/dialect.ts` (L36):**
     - `decimalRegex` di `dialect.ts` L36 adalah `/^DECIMAL\(\d{1,2},\d{1,2}\)$/` (tanpa spasi opsional setelah koma) dan `columnStatsFromSummarize` (`reltab-duckdb.ts` L148) langsung mengakses `DuckDBDialect.columnTypes[columnType]` tanpa `ensureDialectColumnType` → kolom bertipe `DECIMAL(18,2)` atau `DECIMAL(18, 2)` dilewati dan tidak mendapat histogram! → Perbarui `decimalRegex` ke `/^DECIMAL\(\d{1,2},\s?\d{1,2}\)$/` dan gunakan `ensureDialectColumnType(DuckDBDialect, columnType)` di `columnStatsFromSummarize`.
     - `nativeCSVImport` (`csvimport.ts` L66) dan `nativeParquetImport` (L122) membuat `dbConn = await db.connect()` tanpa menutupnya (`await dbConn.close()`) di blok `finally`. Juga `genTableName` (L42–54) bisa menghasilkan kata kunci SQL (mis. file `order.csv` → `order`, `select.csv` → `select`) yang tidak di-quote di `toSql.ts`, sehingga menyebabkan SQL syntax error! → Selalu awali nama tabel dengan prefix aman (mis. `"t_" + ...`) atau cek reserved keywords, dan tutup `dbConn` di `finally`.
     - `DuckDBDriver` constructor (L189, L307) membuat `dbConn` yang tidak pernah dipakai dan langsung disimpan/dilepas. → Hapus `dbConn` tak terpakai atau masukkan ke `connPool` awal.
  4. **`packages/tadviewer/src/components/FormatPanel.tsx` (L31, L75):**
     `selectedColumn` disimpan di `useState(firstCol)`. Jika `formatKind === "column"`, lalu user membuka file lain atau mengganti tipe kolom yang menghapus/mengganti skema, `selectedColumn` masih menunjuk kolom lama → `schema.columnType(selectedColumn!)` melempar `Error: Schema.columnType: unknown column`. → Tambahkan `useEffect` / validasi agar bila `!schema.columnMetadata[selectedColumn]`, fallback ke `firstCol`.
  5. **`packages/tadviewer/src/components/ColumnSelector.tsx` (L37, L52–60):**
     - Karena DuckDB mengembalikan `BIGINT`, `DOUBLE`, `TIMESTAMP` di `rawSchema`, dropdown masih menampilkan `INTEGER` (padahal sama dengan `BIGINT`), `DECIMAL` (sama dengan `DOUBLE`), dan `DATETIME` (sama dengan `TIMESTAMP`). → Filter pilihan yang ekuivalen dengan tipe asli kolom (`origName`) agar user tidak bingung melihat dua opsi identik.
     - `actions.setColumnType(...)` mengembalikan Promise yang tidak di-catch; tambahkan `.catch` / tampilkan error bila gagal.
  6. **`packages/tadviewer/src/components/DataSourceSidebar.tsx` (L104, L197–269):**
     - `Object.assign(rootNodeMap)` memutasi objek state React secara langsung (tanpa `{}` sebagai target pertama). → Ganti menjadi `Object.assign({}, rootNodeMap)` (atau `{ ...rootNodeMap }`).
     - Hapus dead code `INITIAL_STATE` (L197–269) agar bersih.
  7. **`packages/tad-app/app/appMenu.ts` (L46, L54):**
     - `Open File...` dan `Open Directory...` sama-sama memiliki `accelerator: "CmdOrCtrl+O"`! Di Windows/Electron, `Open Directory...` menimpa atau membuat shortcut ambigu. → Ubah `Open Directory...` menjadi `"Shift+CmdOrCtrl+O"`.
- **Kriteria Penerimaan:**
  - File bernama `order.csv` atau file dengan kolom bernama `bin`, `column`, `binCount`, atau bertipe `DECIMAL(18,2)` terbuka dan menampilkan histogram tanpa error.
  - Pivot pada nilai `"A#B#C"` membuka/menutup node dengan benar.
  - `Ctrl+O` membuka `Open File...`, `Ctrl+Shift+O` membuka `Open Directory...`.

---

## 5. Rencana Implementasi Bertahap untuk Claude Code

Eksekusi perbaikan dalam **5 fase berurutan** berikut. Setiap fase harus diakhiri dengan build paket terkait dan verifikasi sebelum lanjut ke fase berikutnya.

### Fase 1 — Core Query Engine & Drivers (`reltab`, `aggtree`, `reltab-duckdb`, `reltab-fs`)
- **Cakupan Bug:** BUG-04 (`toSql.ts`), BUG-08 (`FilterExp.ts`), BUG-03 (guard `IN []` di `FilterExp.ts`), BUG-09 (`remote/server.ts`), BUG-11 (bagian `reltab-fs.ts`), BUG-18 (bagian `aggtree.ts`, `histogram.ts`, `reltab-duckdb.ts`, `csvimport.ts`, `dialect.ts`).
- **Build & Cek Fase 1:**
  Build `reltab`, `aggtree`, `reltab-duckdb`, `reltab-fs`, lalu jalankan:
  `node tools/muc-security/validator-test.js` dan `node tools/muc-security/excel-like-test.js`.

### Fase 2 — Electron Main Process, Preload & Export (`tad-app`)
- **Cakupan Bug:** BUG-01 (`fileExport.ts`, `appWindow.ts`, `electronRenderMain.tsx`), BUG-02 (`appWindow.ts`, `preload.js`, `electronRenderMain.tsx`), BUG-05 (`appWindow.ts`), BUG-11 (`main.ts`, `appWindow.ts`, `package.json`), BUG-13 (bagian `appWindow.ts` & `electronRenderMain.tsx`), BUG-18 (`appMenu.ts`).
- **Build & Cek Fase 2:**
  Pastikan `packages/tad-app` ter-compile (`npm run build-prod` di `packages/tad-app`) tanpa error TypeScript/Webpack (termasuk memastikan bundle renderer `target: "web"` tetap bersih dari modul Node).

### Fase 3 — Filter & Tipe Kolom (`tadviewer`)
- **Cakupan Bug:** BUG-03 (`FilterEditorRow.tsx`, `ValueChecklist.tsx`), BUG-04 (`actions.ts`, `columnTypes.ts`), BUG-06 (`ColumnFilterPopup.tsx` / `columnFilter.ts`), BUG-07 (`columnFilter.ts`, `ColumnFilterPopup.tsx`), BUG-15 (`ValueChecklist.tsx`, `columnFilter.ts`, `ColumnFilterPopup.tsx`, `Footer.tsx`, `FilterEditor.tsx`, `GridPane.tsx`, `actions.ts`), BUG-18 (`ColumnSelector.tsx`).
- **Build & Cek Fase 3:**
  Build `tadviewer` dan jalankan `node tools/muc-security/excel-like-test.js`.

### Fase 4 — DataGrid, Quick Copy, CSP & Stabilitas UI (`tadviewer` & `tad-app` renderer)
- **Cakupan Bug:** BUG-10 (`DataGrid.tsx`), BUG-12 (`TextFormatOptions.ts`, `GridPane.tsx`, `DataGrid.tsx`, `ViewParams.ts`), BUG-13 (bagian `electronRenderMain.tsx` `PivotRequester` & `open-file`), BUG-14 (`PivotRequester.ts`, `DataGrid.tsx`), BUG-16 (`tableCopy.ts`, `DataGrid.tsx`), BUG-17 (`AppPane.tsx`, `actions.ts`, `AppState.ts`), BUG-18 (`DataGrid.tsx` `round()`, `FormatPanel.tsx`, `DataSourceSidebar.tsx`).
- **Build & Cek Fase 4:**
  Build `tadviewer` dan `tad-app` (`npm run build-prod`).

### Fase 5 — Pengujian Regresi, Dokumentasi & Verifikasi Akhir
1. Tambahkan skenario uji regresi otomatis ke `tools/muc-security/excel-like-test.js` dan `tools/muc-security/validator-test.js` (daftar rinci di Bagian 6).
2. Perbarui `MUC-HARDENING.md` (catat penambahan kanal `getOpenParams` di Tahap 4/5 atau bagian perubahan terbaru, serta status perbaikan bug).
3. Jalankan full build & test suite (lihat Bagian 6).

---

## 6. Panduan Pengujian & Verifikasi (Untuk Claude Code)

### 6.1 Skenario Uji Regresi Baru yang Wajib Ditambahkan

Tambahkan test otomatis ke `tools/muc-security/excel-like-test.js`:
1. **BUG-04 (`toSql` passThrough):** Pada tabel `t_gl` (berisi `'12'` dan `'abc'` lalu di-cast ke `INTEGER`/`DECIMAL`), jalankan `getColumnStatsMap` + `getColumnHistogramMap` dan `aggtree.vpivot` serta `.sort()` → harus berhasil tanpa `Conversion Error` dan menghasilkan histogram/pivot yang benar.
2. **BUG-06 (`parseNumber`):** Uji `1,234.5`, `1.234,5`, `1.000.000`, `1,000,000`, `-42,5`, `abc`.
3. **BUG-07 (`decodeColumnFilter` & `shiftDate`):** Uji filter teks `EQ`, filter tanggal `EQ`/`LE` + `colKind`, urutan terbalik `(ISNULL OR IN)` dan `[LE, GE]`, serta `shiftDate("2024-02-30", 1)` menolak tanggal tidak valid.
4. **BUG-08 (`ILIKE` escape):** Tabel berisi `"100% asli"`, `"1000 asli"`, `"A_B"`, `"AXB"`, `"C:\\test"`. Uji `CONTAINS "100%"` hanya cocok 1 baris, `CONTAINS "A_B"` hanya cocok 1 baris, `CONTAINS "C:\\"` cocok 1 baris.
5. **BUG-12 (`TextFormatOptions` & `ViewParams`):** Pastikan output `TextFormatOptions` dengan `urlsAsHyperlinks: true` **tidak mengandung `onclick=`**; pastikan `ViewParams.deserialize` atas JSON dengan `urlsAsHyperlinks: true` meresetnya menjadi `false`.
6. **BUG-15 (`parsePastedValues`):** Paste string Excel `"\"Baris 1\r\nBaris 2\"\r\nNormal"` menghasilkan `["Baris 1\nBaris 2", "Normal"]` (2 nilai, bukan 3).
7. **BUG-16 (`rawCellText`):** Timestamp `"2024-01-31T08:15:00.250Z"` menghasilkan `"2024-01-31 08:15:00.250"`.
8. **BUG-18 (`histogram`, `aggtree`, `csvimport`, `DECIMAL(18,2)`):** Tabel punya kolom bernama `bin`, `column`, `binCount`, serta kolom `DECIMAL(18,2)` menghasilkan `statsMap` & `histoMap` valid; file `order.csv` terimpor dengan nama tabel aman dan lolos `validateTableName`; `encodePath(["A#B#C", "50%100%"])` round-trip lewat `decodePath` tetap utuh.

Tambahkan ke `tools/muc-security/validator-test.js`:
- Uji bahwa payload `FilterExp` dengan `IN []` tidak menyebabkan crash dan `QueryExp` dengan `sort`/`extend` setelah `CastExp` lolos validator.

### 6.2 Perintah Build & Verifikasi (Windows PowerShell)

```powershell
# 1. Build seluruh library
foreach ($p in "reltab", "aggtree", "reltab-duckdb", "reltab-fs", "tadviewer") {
  Push-Location "packages/$p"
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "Build failed: $p" }
  Pop-Location
}

# 2. Jalankan uji regresi keamanan & fitur Excel-like
node tools/muc-security/validator-test.js
node tools/muc-security/excel-like-test.js

# 3. Jalankan unit test Jest per paket (jika tersedia di lingkungan)
Push-Location "packages/reltab"; npm test; Pop-Location
Push-Location "packages/aggtree"; npm test; Pop-Location
Push-Location "packages/reltab-duckdb"; npm test; Pop-Location

# 4. Build aplikasi Electron & package Windows
Push-Location "packages/tad-app"
npm run build-prod
npm run dist
Pop-Location

# 5. Verifikasi Electron Fuses pada executable hasil build
node tools/muc-security/check-fuses.js packages/tad-app/release/win-unpacked/Tad.exe
```

### 6.3 Prompt Siap Pakai untuk Claude Code

Anda dapat menjalankan Claude Code di root direktori repositori `tad-muc` (branch `muc-hardening`) dan memberikan instruksi berikut:

> *"Baca dokumen PRD perbaikan bug di `PRD-bugfix-tad-muc.md`. Kerjakan seluruh bug (BUG-01 sampai BUG-18) secara bertahap mulai dari Fase 1 hingga Fase 5. Patuhi semua Batasan Keamanan pada Bagian 2 (`MUC-HARDENING.md` H1–H30). Setelah menyelesaikan setiap fase, build paket terkait dan jalankan `node tools/muc-security/validator-test.js` serta `node tools/muc-security/excel-like-test.js`, dan laporkan hasil verifikasi per fase sebelum lanjut ke fase berikutnya."*
