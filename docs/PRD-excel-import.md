# PRD – TAD MUC: Import Data from Excel (`.xlsx` Multi-Workbook & Multi-Sheet Skala Besar)

| Atribut | Nilai |
|---|---|
| **Repositori** | `https://github.com/mucitdev-source/tad-muc` |
| **Branch** | `muc-hardening` |
| **Basis Build** | `0.14.0-muc.3` (commit `e4719eb`) |
| **Tanggal** | 5 Desember 2026 |
| **Target Eksekutor** | Claude Code |
| **Dokumen Terkait** | `MUC-HARDENING.md`, `docs/PRD-excel-like.md` |

---

## 1. Latar Belakang, Masalah & Tujuan

Tim Tax Dispute / konsultan PT Multi Utama Consultindo sering menerima General Ledger (GL) klien berukuran sangat besar — hingga **21 juta+ baris** — yang dipecah ke dalam banyak workbook Excel (`.xlsx`) dan banyak sheet di masing-masing workbook.

Selama ini, penggabungan dilakukan secara manual (export tiap sheet menjadi CSV lalu digabung lewat skrip PowerShell), yang menimbulkan 4 masalah utama:
1. **Pergeseran kolom (*schema chaos*):** Sheet A memiliki kolom `Dokumen Ref`, sedangkan Sheet B tidak memilikinya. Penggabungan CSV berbasis posisi kolom menyebabkan data Sheet B bergeser ke kolom yang salah, padahal seharusnya tetap bisa digabung dengan nilai `Dokumen Ref` kosong (`NULL`) pada baris dari Sheet B.
2. **Perbedaan format antar sheet:** Tipe data berbeda (angka vs teks, format tanggal campur, nol di depan pada kode akun/NPWP) sering rusak atau gagal saat dibuka/digabung.
3. **Baris header tidak selalu di baris 1:** Banyak sheet GL memiliki kop laporan, nama PT, atau periode di baris 1–4 sebelum tabel data dimulai.
4. **Keterbatasan memori & waktu:** Membaca banyak file `.xlsx` ke RAM sekaligus menyebabkan *Out-of-Memory* (OOM).

### Tujuan & Ukuran Keberhasilan
Menambahkan fitur **Import Data from Excel** langsung di menu bar TAD MUC (di samping menu **Help**) yang memungkinkan pengguna:
- Memilih banyak file `.xlsx` atau 1 folder sekaligus, memilih sheet, menentukan baris header (auto-detect + override manual), dan meninjau skema gabungan sebelum eksekusi.
- Menggabungkan **21 juta+ baris** secara streaming dan paralel dengan konsumsi RAM terkendali (**< 1–1,5 GB**) menjadi **1 file `.parquet` terkompresi (ZSTD)** yang langsung terbuka di TAD MUC dalam **< 1 detik** (lewat `parquet_scan` tanpa memuat seluruh data ke RAM).
- **Zero data loss:** Konflik tipe antar sheet otomatis dipertahankan sebagai teks (`VARCHAR`), kolom parsial otomatis diisi `NULL` di sheet yang tidak memilikinya, dan 100% offline.

### Ruang Lingkup & Di Luar Cakupan v1
- **Dalam cakupan v1:** Berkas `.xlsx` (multi-file dan multi-sheet), deteksi & pemilihan baris header, normalisasi/pemetaan nama kolom, kolom audit `_source_file` dan `_source_sheet`, penggabungan `UNION BY NAME` ke 1 file `.parquet` (ZSTD), serta ringkasan audit import.
- **Di luar cakupan v1:** Parsing `.xls` biner lama atau `.xlsb` (tampilkan peringatan yang jelas bila pengguna memilih ekstensi tersebut), mengevaluasi ulang formula Excel (selalu membaca *cached value* `<v>` yang tersimpan di XML), menulis balik ke file Excel klien (input selalu *read-only*), dan integrasi `tadweb-app`.

---

## 2. Keputusan Desain yang Telah Disepakati

| Keputusan | Pilihan Final | Alasan |
|---|---|---|
| **1. Format Input** | Mayoritas `.xlsx` | Fokus parser `.xlsx` (OOXML ZIP); file `~$*.xlsx` (lock file Excel) dilewati otomatis; file `.xls`/`.xlsb` diberi pesan informatif |
| **2. Posisi Baris Header** | Dinamis (tidak harus baris 1) | Auto-detect baris header di 30 baris pertama + preview 10 baris awal + override manual per sheet atau terapkan ke semua sheet |
| **3. Engine Pembaca** | **Opsi 1: Pure JS/TS Streaming (`yauzl` + `saxes`) di `worker_threads` paralel** | 100% offline, hemat RAM (streaming baris per baris), fleksibel menangani format tanggal/kop Excel, tidak perlu load ekstensi C++ DuckDB (patuh H5) dan tetap `npmRebuild: false` (patuh H26) |
| **4. Format Output** | **1 file `.parquet` (kompresi ZSTD)** | Menyusutkan 21 juta baris (~2–4 GB `.xlsx`) menjadi ~200–500 MB; langsung dibuka TAD sebagai `VIEW` tanpa memenuhi RAM; bisa dibuka ulang kapan saja tanpa import ulang |
| **5. Konflik Tipe Antar Sheet** | **Opsi (a): Fallback ke `VARCHAR` (Zero Data Loss)** | Jika ada campuran tipe, nilai teks tak terduga, error Excel (`#N/A`), atau nol di depan (*leading zero*), kolom disimpan sebagai `VARCHAR` agar tidak ada data yang hilang menjadi `NULL` |

---

## 3. Pengalaman Pengguna (UX) & Penempatan Menu

### 3.1 Penempatan Menu (`packages/tad-app/app/appMenu.ts`)
Tambahkan menu top-level **`Import Data from Excel`** tepat **di sebelah menu `Help`** (pada macOS berada di antara `View`/`Debug` dan `Help`; pada Windows/Linux juga di sebelah kiri `Help`):
- Label menu utama: `Import Data from Excel`
- Submenu item: `Import & Gabungkan File Excel (.xlsx)...` dengan accelerator `Shift+CmdOrCtrl+I`
- Dapat dibuka kapan saja (baik saat jendela masih kosong maupun saat sedang melihat data). Mengklik menu ini membuka jendela Wizard khusus (`BrowserWindow` terpisah, atau memfokuskan jika sudah terbuka).

### 3.2 Alur Wizard 4 Langkah

#### Langkah 1 — Pilih File / Folder Input
- Tombol **Tambah File `.xlsx`...** (multi-select via `dialog.showOpenDialog`) dan **Tambah Folder...** (dengan opsi checkbox *"Sertakan subfolder"*).
- Daftar file terpilih menampilkan nama file, folder asal, dan ukuran file; pengguna bisa menghapus file satu per satu atau *Kosongkan Daftar*.
- Lewati otomatis file sementara Excel (`~$*.xlsx`). Jika folder berisi file `.xls` atau `.xlsb`, tampilkan callout peringatan bahwa format tersebut belum didukung pada v1 dan harus disimpan ulang sebagai `.xlsx`.
- Tombol **Pindai Sheet →** memindai metadata semua workbook secara cepat tanpa membaca seluruh isi sheet.

#### Langkah 2 — Pilih Sheet & Baris Header
- Tabel daftar seluruh `(File, Sheet)` hasil pindai:
  - Checkbox ikutsertakan (tersedia *Pilih Semua*, *Hapus Semua*, dan kotak filter nama sheet agar mudah melewati sheet seperti `Summary`/`Pivot`).
  - Kolom angka **Baris Header** (1-based, terisi hasil auto-detect) + tombol **Terapkan ke semua sheet** atau edit per sheet.
  - Indikator perkiraan jumlah baris dari dimensi `<dimension ref="..."/>` jika tersedia.
- **Panel Preview** (di samping/bawah): klik salah satu `(File, Sheet)` untuk melihat **15 baris pertama** hasil pembacaan streaming, dengan baris header disorot warna dan baris di atasnya ditandai akan dilewati.
- **Opsi pembersihan data:**
  - `[x]` Lewati baris yang kosong seluruhnya (default: **ON**)
  - `[x]` Samakan nama header dengan trim spasi & abaikan huruf besar/kecil (default: **ON**)
  - `[x]` Tambahkan kolom pelacak `_source_file` dan `_source_sheet` (default: **ON**)

#### Langkah 3 — Preview Skema Gabungan & Pemetaan Kolom
- Menampilkan matriks seluruh kolom unik gabungan dari sheet yang dipilih:
  - **Nama Kolom Output** (dapat diedit — jika dua baris kolom diberi nama output yang sama, mis. `"Doc Ref"` diubah menjadi `"Dokumen Ref"`, keduanya akan digabung ke kolom yang sama secara aman melalui `UNION BY NAME`!).
  - **Cakupan Sheet:** mis. `12 / 12 sheet` (hijau) atau `7 / 12 sheet` (kuning, dengan tooltip/daftar sheet yang tidak memiliki kolom tersebut dan akan bernilai kosong/`NULL`).
  - **Prediksi Tipe Awal (dari sampel):** mis. `BIGINT`, `DOUBLE`, `DATE`, `VARCHAR`, disertai badge bila terdeteksi potensi konflik/teks.
  - Checkbox **Sertakan** per kolom.
- Pemilihan lokasi simpan via tombol **Pilih File Output `.parquet`...** (`dialog.showSaveDialog` dengan filter `Parquet files (*.parquet)`).
- Tombol **Mulai Import & Gabung →**.

#### Langkah 4 — Eksekusi Paralel, Progress & Ringkasan Audit
- Selama proses berjalan:
  - Progress bar keseluruhan (Tahap 1: Memproses sheet → Tahap 2: Menggabungkan ke `.parquet`).
  - Status per file/sheet yang sedang dikerjakan worker, jumlah baris terproses real-time, dan estimasi waktu berjalan.
  - Tombol **Batal** yang menghentikan worker secara bersih dan menghapus seluruh berkas sementara.
- Setelah selesai (**Ringkasan Import / Audit Log**):
  - Jumlah file & sheet diproses, **total baris gabungan**, ukuran file `.parquet` hasil, dan durasi total.
  - Tabel rincian **jumlah baris per file & sheet** (memudahkan konsultan mencocokkan *control total* GL klien).
  - Daftar kolom yang otomatis jatuh ke `VARCHAR` (beserta alasannya, mis. konflik tipe / leading zero / teks campuran) dan daftar kolom yang hanya ada di sebagian sheet (diisi `NULL` di sheet lain).
  - Tombol **Salin Ringkasan** (ke clipboard lewat IPC aman) dan tombol utama **Buka di TAD Sekarang** (langsung membuka file `.parquet` hasil di jendela TAD MUC).

---

## 4. Arsitektur Teknis (Anti-OOM untuk 21 Juta Baris)

### 4.1 Pipeline Out-of-Core

```mermaid
flowchart TD
    A["Input: Banyak File .xlsx / Folder (Read-Only)"] --> B["Tahap 1: Scan Metadata Cepat (daftar sheet + 30 baris awal)"]
    B --> C["Wizard Step 2 & 3: Pilih Sheet, Baris Header & Mapping Kolom"]
    C --> D["Worker Pool (Node worker_threads, maks 2-3 workbook paralel)"]
    D --> E["Stream per Sheet via yauzl + saxes -> Temp CSV (sentinel NULL)"]
    E --> F["Main Process: Konversi Temp CSV -> Staging .parquet (ZSTD, all_varchar=true)"]
    F --> G["Hapus Temp CSV segera setelah staging .parquet jadi"]
    D -.-> H["Kumpulkan ColumnTypeStats per kolom tiap sheet"]
    G --> I["Resolusi Tipe Gabungan (Opsi 5a: Konflik -> VARCHAR)"]
    H --> I
    I --> J["DuckDB Out-of-Core: read_parquet(..., union_by_name=true) + CAST/TRY_CAST aman -> 1 Output .parquet (ZSTD)"]
    J --> K["Hapus Folder Temp di finally"]
    K --> L["Tampilkan Ringkasan & Buka Output .parquet di Jendela TAD"]
```

**Mengapa staging bertahap ke `.parquet` per sheet jauh lebih efisien untuk 21 juta baris?**
1. **Heap Node.js tetap kecil (< 400 MB):** Tidak pernah menampung seluruh workbook di RAM. Worker membaca `sharedStrings.xml` sekali per workbook, lalu mengalirkan setiap `sheetN.xml` baris demi baris ke temp CSV yang langsung dikompres menjadi staging `.parquet` lalu file temp CSV-nya langsung dihapus.
2. **DuckDB bekerja *out-of-core*:** Pada tahap penggabungan akhir, DuckDB membaca seluruh staging `.parquet` dengan `read_parquet([...], union_by_name=true)` dan menulis langsung ke 1 file `.parquet` akhir menggunakan `COPY (...) TO ... (FORMAT PARQUET, COMPRESSION 'zstd')` dengan `SET preserve_insertion_order = false;` dan `SET temp_directory = ...;` agar dapat menumpahkan memori ke disk jika diperlukan tanpa crash OOM.
3. **Zero data loss pada nilai `NULL` vs string kosong `""`:** Saat streaming ke temp CSV, sel kosong/tidak ada ditulis sebagai token sentinel khusus (mis. `__TAD_EXCEL_NULL__`) dan string `""` ditulis sebagai `""`, lalu DuckDB membaca dengan `nullstr='__TAD_EXCEL_NULL__'`.

### 4.2 Detail Teknis Parsing `.xlsx` (`xlsxStreamReader.ts`)

Parser streaming `.xlsx` wajib menangani realitas file Excel klien di lapangan:
1. **Pemetaan Sheet yang Akurat (`workbook.xml` + `_rels/workbook.xml.rels`):**
   - Jangan berasumsi `sheet1.xml` adalah sheet pertama! Baca `<sheet name="..." r:id="..."/>` di `xl/workbook.xml` dan hubungkan `r:id` ke `Target` di `xl/_rels/workbook.xml.rels` (tangani path relatif seperti `worksheets/sheet3.xml` maupun `/xl/worksheets/sheet3.xml`).
   - Baca juga atribut `workbookPr/@date1904` (`"1"` atau `"true"` untuk sistem tanggal Mac 1904).
2. **Hemat Memori untuk `xl/sharedStrings.xml`:**
   - Pada workbook dengan jutaan baris, tabel `sharedStrings` dapat berisi ratusan ribu string unik. Alih-alih membuat ratusan ribu objek JS besar, simpan teks dalam struktur kompak (mis. `string[]` langsung jika < 500k entri, atau gabungan UTF-8 `Buffer` + `Uint32Array` offset table untuk workbook raksasa) dan gabungkan seluruh elemen `<t>` di dalam satu `<si>` (termasuk *rich text* `<r><t>...</t></r>`).
   - **Penting:** Begitu seluruh sheet dalam 1 workbook selesai diproses di worker, bebaskan referensi `sharedStrings` agar GC langsung mengosongkan RAM sebelum workbook berikutnya.
3. **Deteksi Format Tanggal dari `xl/styles.xml`:**
   - Baca `<numFmts>` (custom format) dan `<cellXfs>` (`numFmtId` untuk setiap indeks style `s="..."` pada `<c>`).
   - Built-in Excel date/time `numFmtId`: `14–22` dan `45–47` adalah tanggal/waktu.
   - Untuk `numFmtId >= 164` (custom format), periksa `formatCode` **setelah membuang teks literal dalam `"..."` dan tag warna/lokal `[...]`**: jika mengandung token tanggal/jam (`y`, `m`, `d`, `h`, `s` di luar konteks teks) dan bukan format mata uang/angka murni, tandai sebagai tanggal/waktu (`date` vs `timestamp` tergantung adanya komponen jam `h`/`s`/AM-PM).
   - Konversi Excel serial number ke ISO `YYYY-MM-DD` / `YYYY-MM-DD HH:MM:SS(.sss)`:
     - Sistem 1900: perhitungkan bug tahun kabisat 1900 Excel (`serial >= 60` dikurangi 1 hari; epoch `1899-12-30` untuk `serial > 60`).
     - Sistem 1904: epoch `1904-01-01`.
4. **Penyelarasan Kolom & Sel Kosong (`r="AA15"`):**
   - XML worksheet Excel melompati sel kosong! Parser wajib men-decode referensi sel (`A1`, `AA15`, dst.) ke indeks kolom 0-based (jika atribut `r` tidak ada, increment indeks kolom sebelumnya) dan mengisi celah yang terlewat dengan `null`.
   - Abaikan sel atau baris di atas `headerRow` (1-based).
5. **Penanganan Tipe Sel `<c t="...">`:**
   - `t="s"` (shared string): ambil dari `sharedStrings[parseInt(v)]` → statistik `textCount` (atau cek apakah leading zero jika berasal dari teks).
   - `t="inlineStr"` (`<is><t>...</t></is>` / `<is><r><t>...</t></r></is>`) atau `t="str"` (cached string formula): simpan teks apa adanya → `textCount`.
   - `t="b"` (boolean): `"1"` / `"TRUE"` → `true`, `"0"` / `"FALSE"` → `false` → `boolCount`.
   - `t="e"` (error Excel seperti `#N/A`, `#DIV/0!`, `#REF!`): simpan literal string error-nya dan naikkan `textCount` agar nilai error tidak hilang menjadi `NULL` dan kolom otomatis jatuh ke `VARCHAR` (Opsi 5a).
   - `t="n"` atau tanpa `t` (angka / tanggal):
     - Jika `cellStyleIsDateTime(s)` → konversi serial ke ISO date/timestamp → naikkan `dateCount` atau `timestampCount`.
     - Jika angka biasa: cek apakah bilangan bulat dalam rentang signed 64-bit `[-9223372036854775808, 9223372036854775807]` (`intCount`) atau pecahan (`floatCount`).
   - **Deteksi Leading Zero pada Nilai Teks:** Jika nilai string memenuhi `/^0\d+$/` (mis. `"00101"`, `"012345"`), naikkan `leadingZeroCount` (dijamin bertahan sebagai `VARCHAR`).
6. **Normalisasi & Pemetaan Header:**
   - Bersihkan karakter whitespace (`trim()`), ganti header kosong menjadi `Column_<N>`, dan jika dalam 1 sheet ada dua kolom bernama sama setelah normalisasi, beri akhiran `_2`, `_3`, dst.
   - Jika opsi *"Samakan nama header (trim & case-insensitive)"* aktif, cocokkan nama kolom lintas sheet tanpa membedakan huruf besar/kecil dan pakai tampilan nama kanonik (atau hasil edit user di Langkah 3).
   - Jangan izinkan nama kolom data menimpa `_source_file` / `_source_sheet` jika diaktifkan (atau beri penamaan yang aman).

### 4.3 Aturan Resolusi Tipe Gabungan (Opsi 5a — Zero Data Loss)

Setiap worker mengembalikan statistik `ColumnTypeStats` per kolom target untuk setiap sheet:
`{ totalNonNull, intCount, floatCount, textCount, dateCount, timestampCount, boolCount, leadingZeroCount }`.

Gabungkan `ColumnTypeStats` untuk setiap kolom output across seluruh sheet yang dipilih:
1. Jika `totalNonNull === 0` → `VARCHAR`.
2. Jika `textCount > 0` atau `leadingZeroCount > 0` → `VARCHAR` (jaminan zero data loss, tidak ada angka/teks/error yang terbuang).
3. Hitung berapa kategori berbeda yang bernilai `> 0` di antara `{ numeric (int+float), temporal (date+timestamp), bool }`:
   - Pengecualian: ada tanggal, **semua** angkanya bilangan bulat serial tanggal 1950–2100 (sistem 1900, mis. `45657` di sheet berformat General), dan minimal 1/3 selnya tanggal berformat → **`DATE`**/**`TIMESTAMP`**; serial itu dikonversi ke tanggal saat merge. Di bawah 1/3 tetap `VARCHAR` dengan alasan di audit (`docs/PRD-tanggal-serial-excel.md` 4.1).
   - Jika `> 1` kategori aktif (konflik tipe, mis. sheet A angka dan sheet B boolean/tanggal) → **`VARCHAR`**.
4. Jika hanya kategori **numerik**:
   - Semua `intCount` dan tidak ada `floatCount` (serta semua nilai min/max masuk rentang `BIGINT` 64-bit) → **`BIGINT`**.
   - Ada `floatCount` (atau campuran `int` + `float`) → **`DOUBLE`**.
5. Jika hanya kategori **temporal**:
   - Hanya `dateCount` (tanpa jam) → **`DATE`**.
   - Ada `timestampCount` (atau campuran `date` + `timestamp`) → **`TIMESTAMP`**.
6. Jika hanya kategori **boolean** → **`BOOLEAN`**.

Untuk kolom dengan tipe target selain `VARCHAR`, pada query penggabungan akhir gunakan `CAST` / `TRY_CAST` terhadap staging `.parquet` (`all_varchar=true`). Karena statistik dikumpulkan **100% dari seluruh baris** (bukan hanya 100 baris sampel!), setiap nilai pada kolom non-`VARCHAR` dijamin valid dan tidak ada data yang hilang menjadi `NULL`.

### 4.4 Daftar Berkas Baru & Perubahan Webpack / Packaging

- **Main Process & Engine (`packages/tad-app/app/`):**
  - `packages/tad-app/app/excel/excelTypes.ts` — tipe data konfigurasi scan, sheet preview, mapping kolom, stats, progress, dan audit summary.
  - `packages/tad-app/app/excel/xlsxStreamReader.ts` — parser streaming OOXML (`yauzl` + `saxes`), preview 15 baris, auto-detect header, dan ekstraksi stream ke temp CSV + statistik kolom.
  - `packages/tad-app/app/excel/excelImportWorker.ts` — entry `worker_threads` untuk memproses workbook/sheet secara paralel dan melaporkan progress/cancel.
  - `packages/tad-app/app/excel/excelImportOrchestrator.ts` — koordinator pool worker, staging DuckDB `.parquet`, penggabungan `union_by_name=true`, serta cleanup direktori temp.
  - `packages/tad-app/app/excelImportWindow.ts` — manajemen `BrowserWindow` Wizard & registrasi handler IPC aman + otorisasi path per sesi.
  - `packages/tad-app/app/excelImportPreload.js` — preload sandboxed `window.tadExcelImport`.
  - Modifikasi `packages/tad-app/app/appMenu.ts` (menu **`Import Data from Excel`** di samping **`Help`**) dan `packages/tad-app/app/main.ts` (inisialisasi handler IPC Wizard).
- **Renderer Wizard (`packages/tad-app/html/` & `packages/tad-app/src/excelImport/`):**
  - `packages/tad-app/html/excel-import.html` — halaman HTML dengan CSP ketat (`script-src 'self'`).
  - `packages/tad-app/src/excelImportRenderMain.tsx` — entry renderer Wizard (`target: "web"`).
  - `packages/tad-app/src/excelImport/` — komponen UI Wizard 4 langkah + CSS/LESS (`ExcelImportApp.tsx`, `StepSelectFiles.tsx`, `StepSelectSheets.tsx`, `StepColumnMapping.tsx`, `StepProgressSummary.tsx`).
- **Build & Packaging (`packages/tad-app/webpack.config.js` & `package.json`):**
  - Tambah bundle ke-3 `target: "node"` untuk worker (`entry: { excelWorker: "./app/excel/excelImportWorker.ts" }` → `dist/excelWorker.bundle.js`) — atau masukkan sebagai entry pada config `app` dengan `externalsPresets: { node: true }`.
  - Tambah entry renderer ke-2 pada config `render` (`target: "web"`, `excelImport: "./src/excelImportRenderMain.tsx"` → `dist/excelImport.bundle.js`).
  - Perbarui `build:preload` di `packages/tad-app/package.json` untuk menyalin `app/excelImportPreload.js` ke `dist/excelImportPreload.js`.
  - **Catatan penting Electron Fuses (`OnlyLoadAppFromAsar: true`) & `worker_threads`:** Uji langsung pada hasil package `win-unpacked/Tad.exe` apakah Node `worker_threads` dapat memuat `dist/excelWorker.bundle.js` dari dalam `app.asar`. Jika Node `Worker` di Electron menolak path di dalam ASAR, unpack khusus `dist/excelWorker.bundle.js` via `asarUnpack` (tetap sesuai `OnlyLoadAppFromAsar` untuk main/renderer script, atau cek perilaku Electron 45.4.1 pada Windows runner).

---

## 5. Batasan Keamanan & Hardening (WAJIB)

Seluruh fitur baru **WAJIB** mematuhi `MUC-HARDENING.md` (H1–H30):

1. **Isolasi Jendela Wizard (H17–H22):**
   - `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `spellcheck: false`.
   - `excel-import.html` wajib memakai CSP ketat:
     `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`.
   - Preload `excelImportPreload.js` hanya mengekspos API sempit `window.tadExcelImport` dengan allow-list kanal; listener tidak menerima `IpcRendererEvent`.
   - Semua handler IPC di main process wajib memeriksa `assertTrustedSender(event, channel)`.
2. **Otorisasi Path Berbasis Sesi (Anti-Arbitrary File Read/Write):**
   - Renderer **tidak pernah** mengirim string path file input atau output secara bebas ke main process.
   - Main process menyimpan daftar file terizinkan dari `dialog.showOpenDialog` (diberi `fileId` acak/berurut) dan path output yang disetujui dari `dialog.showSaveDialog` (diberi `outputToken`). Renderer hanya mengirim `fileId` dan `outputToken` beserta konfigurasi sheet/kolom.
   - Seluruh file `.xlsx` klien hanya dibuka untuk dibaca (*read-only*), tidak pernah dimodifikasi.
3. **Pertahanan Parser `.xlsx` (Untrusted Input dari Pihak Luar):**
   - **Anti-XXE:** Gunakan `saxes` tanpa resolver entitas eksternal; tolak dokumen XML yang mengandung `<!DOCTYPE` atau `<!ENTITY` sebelum/selama parsing.
   - **Anti-ZIP Bomb & Path Traversal:** Tolak entri ZIP dengan `..` atau path absolut; batasi jumlah entri maksimum per arsip (mis. 5.000 entri), batas ukuran `sharedStrings.xml` / `styles.xml` yang wajar, serta batas rasio/ukuran dekompresi untuk mencegah ZIP bomb melumpuhkan workstation.
   - Seluruh teks sel yang ditampilkan di tabel preview UI Wizard dirender aman oleh React (tanpa `dangerouslySetInnerHTML`).
4. **Keamanan SQL DuckDB (H5, H6, H8, H10):**
   - DuckDB internal untuk staging & merge tetap mematuhi `SET autoinstall_known_extensions = false; SET autoload_known_extensions = false;` dan `initS3` tetap no-op (0 koneksi keluar).
   - Semua path file staging CSV/Parquet dan output `.parquet` di-escape dengan `sqlStringLiteral` (gandakan `'`, tolak `\0`).
   - Semua nama kolom dan alias kolom di-quote dengan `DuckDBDialect.quoteCol` (`"` digandakan menjadi `""`).
   - Nama sheet & nama file pada `_source_file` / `_source_sheet` hanya disisipkan sebagai string literal SQL melalui `sqlStringLiteral`, tidak pernah diinterpolasi mentah.
5. **Dependensi npm Baru yang Diizinkan (Minim & Terkendali):**
   - Hanya diizinkan menambahkan **`yauzl`** (pembaca ZIP streaming pure-JS) dan **`saxes`** (parser XML SAX streaming pure-JS) + `@types/yauzl` di `devDependencies` pada `packages/tad-app/package.json`.
   - Keduanya murni JavaScript (tidak butuh compiler C++ / `node-gyp`, menjaga `npmRebuild: false` H26). Pin versi persisnya dan jalankan `npm audit`.

---

## 6. Rencana Implementasi Bertahap (Untuk Claude Code)

Kerjakan dalam **5 fase berurutan**. Build dan verifikasi setiap fase sebelum berpindah ke fase berikutnya.

### Fase 1 — Dependensi & Core Streaming `.xlsx` Reader
- Tambahkan `yauzl` dan `saxes` (serta `@types/yauzl`) ke `packages/tad-app/package.json` dan instal.
- Buat `packages/tad-app/app/excel/excelTypes.ts` dan `packages/tad-app/app/excel/xlsxStreamReader.ts`:
  - Pembaca ZIP aman (anti-traversal, batas entri/rasio ZIP bomb) dan parser XML aman (tolak `<!DOCTYPE`/`<!ENTITY`).
  - Pemetaan `workbook.xml` + `workbook.xml.rels`, `sharedStrings.xml`, `styles.xml`, `date1904`, konversi serial tanggal Excel, decode sel `r="AA12"`, preview 15 baris, auto-detect header, serta streaming ke temp CSV + pengumpulan `ColumnTypeStats`.
- Buat generator fixture `.xlsx` sintetis (murni di Node memakai `zlib` + CRC32 atau helper test di `tools/muc-security/`) dan uji unit `xlsxStreamReader` langsung.

### Fase 2 — Worker Pool & DuckDB Staging/Merge Orchestrator
- Buat `packages/tad-app/app/excel/excelImportWorker.ts` dan `packages/tad-app/app/excel/excelImportOrchestrator.ts`.
- Implementasikan worker pool (maks `Math.min(3, Math.max(1, os.cpus().length - 1))` workbook paralel), pembatalan (*cancel*) yang menghentikan worker & menutup stream, konversi temp CSV → staging `.parquet`, penghapusan temp CSV segera, algoritma resolusi tipe Opsi 5a, dan query DuckDB `read_parquet(..., union_by_name=true)` → output `.parquet` (ZSTD) + cleanup temp di `finally`.
- Verifikasi dengan dataset multi-file & multi-sheet lewat skrip Node.

### Fase 3 — Integrasi Electron, Preload, Menu Bar & Webpack
- Buat `packages/tad-app/app/excelImportWindow.ts` dan `packages/tad-app/app/excelImportPreload.js` dengan otorisasi path sesi (`fileId` / `outputToken`) dan `assertTrustedSender`.
- Tambahkan menu **`Import Data from Excel`** di samping **`Help`** pada `packages/tad-app/app/appMenu.ts` dan inisialisasi IPC pada `packages/tad-app/app/main.ts` + penghubung membuka file `.parquet` hasil langsung di jendela TAD utama (`appWindow.createFromFile` / kirim ke jendela aktif).
- Perbarui `packages/tad-app/webpack.config.js` dan `packages/tad-app/package.json` (`build:preload`, entry `excelWorker` & `excelImport`), lalu buat `packages/tad-app/html/excel-import.html`.

### Fase 4 — UI Wizard 4 Langkah (`tad-app` Renderer)
- Buat `packages/tad-app/src/excelImportRenderMain.tsx` dan komponen React 18 + Blueprint 4 di `packages/tad-app/src/excelImport/`:
  - Langkah 1 (Pilih File/Folder + peringatan `.xls`/`.xlsb`),
  - Langkah 2 (Checklist Sheet + Baris Header + Preview 15 baris + opsi pembersihan),
  - Langkah 3 (Preview Matriks Kolom Gabungan + edit/merge nama kolom + indikator cakupan + pilih output `.parquet`),
  - Langkah 4 (Progress real-time + Cancel + Ringkasan Audit + Salin Ringkasan + Buka di TAD Sekarang).
- Jalankan `npm run build-prod` di `packages/tad-app` untuk memastikan bundle web terkompilasi bersih tanpa modul Node.

### Fase 5 — Pengujian Regresi, Uji Skala, Packaging & Dokumentasi
- Buat skrip uji otomatis `tools/muc-security/excel-import-test.js` (cakupan lengkap di Bagian 7).
- Tambahkan step menjalankan `node tools/muc-security/excel-import-test.js` pada `.github/workflows/build-windows.yml`.
- Jalankan `npm run dist` di `packages/tad-app`, verifikasi `check-fuses.js`, dan uji runtime fitur Import Excel pada hasil packaging `win-unpacked/Tad.exe` (termasuk memastikan `worker_threads` berfungsi di bawah `OnlyLoadAppFromAsar: true`).
- Perbarui `MUC-HARDENING.md` dengan catatan kontrol keamanan fitur Import Excel (jendela sandboxed, kanal IPC, anti-XXE/ZIP bomb, SQL escaping).

---

## 7. Skenario Uji & Kriteria Penerimaan

### 7.1 Skenario Wajib di `tools/muc-security/excel-import-test.js`

1. **Skema Berbeda Antar Sheet & Workbook:**
   - Workbook 1 (`gl_jan.xlsx`) Sheet `Januari`: kolom `Tanggal`, `Akun`, `Dokumen Ref`, `Debit`.
   - Workbook 2 (`gl_feb.xlsx`) Sheet `Februari`: kolom `Debit`, `Tanggal`, `Akun` (urutan terbalik, tanpa `Dokumen Ref`).
   - Hasil `.parquet`: semua baris ada, kolom `Dokumen Ref` pada baris dari `Februari` bernilai `NULL`, nilai `Debit` & `Akun` tidak pernah tertukar.
2. **Header Bukan di Baris 1:**
   - Sheet dengan kop perusahaan di baris 1–4 dan header di baris 5: auto-detect menemukan baris 5 dan preview/import membaca header dengan benar (baris 1–4 dilewati).
3. **Konflik Tipe Antar Sheet (Opsi 5a — Zero Data Loss):**
   - Sheet A kolom `Nominal` berisi angka semua (`1000`, `2500`); Sheet B kolom `Nominal` berisi `3000` dan `"TBD"` atau `"#N/A"`.
   - Hasil `.parquet`: tipe kolom menjadi `VARCHAR` dan nilai `"TBD"` / `"#N/A"` tetap utuh (tidak berubah `NULL`).
4. **Leading Zero:**
   - Kolom teks `Kode_Akun` berisi `"00101"` dan `"01020"`. Hasil `.parquet` bertipe `VARCHAR` dengan `"00101"` utuh.
5. **Format Tanggal Excel (1900 & 1904):**
   - Sel numerik dengan style tanggal (`numFmtId` built-in 14 dan custom `dd/mm/yyyy`) serta `date1904="1"` terkonversi akurat ke `DATE`/`TIMESTAMP`.
6. **Normalisasi & Merge Nama Kolom:**
   - `"Dokumen Ref "` di Sheet A dan `"dokumen ref"` di Sheet B otomatis tergabung; rename manual `"Doc Ref"` → `"Dokumen Ref"` menggabungkan kedua kolom di hasil akhir.
7. **Kolom Audit & Ringkasan:**
   - `_source_file` dan `_source_sheet` terisi akurat; total baris `.parquet` sama persis dengan jumlah baris seluruh sheet input.
8. **Uji Keamanan (XXE, ZIP Bomb, SQL Injection):**
   - File `.xlsx` dengan `<!DOCTYPE ...>` / `<!ENTITY ...>` ditolak dengan error yang jelas.
   - File `.xlsx` dengan entri ZIP traversal (`../../evil.xml`) ditolak.
   - Nama sheet & nama kolom berisi `'); DROP TABLE t; --` aman di-quote dan tersimpan sebagai nilai/nama kolom tanpa eksekusi SQL.
9. **Uji Skala & Kebersihan Memori/Temp:**
   - Gabungkan **1.000.000 baris** sintetis lintas 4 file / 8 sheet (simulasi skala besar yang tetap cepat di CI): pastikan selesai sukses, total baris = 1.000.000, puncak RSS memori worker & main process terkendali, direktori temp terhapus bersih setelah selesai maupun saat dibatalkan (*cancel*), dan file `.parquet` hasil dapat dibuka & di-query normal melalui `reltab-duckdb` (`nativeParquetImport` + `evalQuery` + `rowCount`).
10. **Uji Regresi Lama:**
    - `validator-test.js`, `excel-like-test.js`, dan `check-fuses.js` tetap `RESULT: PASS`.

### 7.2 Perintah Build & Verifikasi (Windows PowerShell)

```powershell
# 1. Bootstrap & build seluruh library dasar
foreach ($p in "reltab", "aggtree", "reltab-duckdb", "reltab-fs", "tadviewer") {
  Push-Location "packages/$p"
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "Build failed: $p" }
  Pop-Location
}

# 2. Build tad-app (termasuk bundle excelImport & excelWorker)
Push-Location "packages/tad-app"
npm run build-prod
if ($LASTEXITCODE -ne 0) { throw "tad-app build-prod failed" }
Pop-Location

# 3. Jalankan seluruh uji regresi keamanan & fitur Excel
node tools/muc-security/validator-test.js
node tools/muc-security/excel-like-test.js
node tools/muc-security/excel-import-test.js

# 4. Package Windows & verifikasi Electron Fuses
Push-Location "packages/tad-app"
npm run dist
if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }
Pop-Location
node tools/muc-security/check-fuses.js packages/tad-app/release/win-unpacked/Tad.exe
```

### 7.3 Prompt Siap Pakai untuk Claude Code

> *"Baca dokumen PRD di `PRD-excel-import.md`. Implementasikan fitur **Import Data from Excel** secara bertahap dari Fase 1 hingga Fase 5. Patuhi seluruh batasan keamanan pada Bagian 5 dan `MUC-HARDENING.md` (H1–H30). Pastikan tidak membaca seluruh `.xlsx` ke RAM (wajib streaming via `yauzl` + `saxes` di `worker_threads` lalu gabung out-of-core via DuckDB `read_parquet(..., union_by_name=true)` menjadi 1 file `.parquet`). Setelah setiap fase selesai, build paket terkait dan verifikasi dengan skrip pengujian hingga seluruh test di Bagian 7 lulus (`RESULT: PASS`)."*
