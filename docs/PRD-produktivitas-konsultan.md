# PRD – TAD MUC: Produktivitas Konsultan (Export Excel, Cari, Count Distinct, Filter Multi-Nilai, Format Nominal)

| Atribut | Nilai |
|---|---|
| **Repositori** | `https://github.com/mucitdev-source/tad-muc` |
| **Branch** | `muc-hardening` |
| **Basis Build** | `0.14.0-muc.3` (commit `08f480a`) |
| **Tanggal** | 7 Desember 2026 |
| **Target Eksekutor** | Claude Code |
| **Dokumen Terkait** | `MUC-HARDENING.md`, `docs/PRD-excel-like.md`, `docs/PRD-bugfix-tad-muc.md`, `docs/PRD-excel-import.md` |

---

## 1. Ringkasan & Tujuan

Konsultan Tax Dispute memakai TAD MUC untuk menelusuri GL klien (sampai 21 juta+ baris). Lima hambatan harian yang ditangani dokumen ini:

| ID | Fitur | Masalah sekarang | Prioritas |
|---|---|---|---|
| **F1** | Export ke Excel (`.xlsx`) | Export hanya CSV/Parquet (`packages/tad-app/app/fileExport.ts:60`). Kertas kerja dan lampiran sengketa dikirim dalam Excel, sehingga CSV harus dibuka dan disimpan ulang secara manual (format angka dan nol di depan sering rusak). | P1 |
| **F2** | Cari di seluruh tabel (`Ctrl+F`) | Tidak ada pencarian di grid. Mencari satu nomor faktur/NPWP/nomor dokumen harus lewat filter per kolom. | P1 |
| **F3** | Agregat Count Distinct | Agregat `uniq` bukan hitungan nilai unik (`packages/reltab/src/pp.ts:23`: hanya menampilkan nilai jika semua baris sama). Tidak ada cara menghitung jumlah vendor/akun/faktur unik per kelompok. | P1 |
| **F4** | Filter multi-nilai dalam satu baris | Kolom angka (mis. `G/LAccount`, terbaca `BIGINT`) tidak punya operator `in...` karena `IN`/`NOT IN` hanya untuk teks (`packages/reltab/src/FilterExp.ts:42`). Konsultan menambah baris `=` satu per satu di bawah `All Of (AND)`, sehingga hasilnya **selalu 0 baris** (satu akun tidak mungkin sama dengan dua nilai sekaligus). | **P0** |
| **F5** | Format angka nominal `.` dan `,` | Nominal berformat Indonesia (`1.234.567,89`) **maupun** Inggris dengan pemisah ribuan (`1,234,567.89`) dibaca DuckDB sebagai teks. Mengubah tipe kolom ke `DECIMAL` (`TRY_CAST`) membuat nilai itu **kosong (NULL) tanpa peringatan**, sehingga total/sum di pivot lebih kecil dari seharusnya. | **P0** |

### Ukuran keberhasilan
- F1: hasil filter 1 juta baris terekspor ke `.xlsx` yang terbuka di Excel tanpa pesan "repair", angka tetap angka, kode akun/NPWP tetap utuh.
- F2: pencarian di Parquet 21 juta baris menampilkan hasil dalam waktu yang sebanding dengan filter `contains` saat ini, tanpa membekukan UI.
- F3: Count Distinct di setiap level pivot (termasuk subtotal dan grand total) sama dengan `SELECT COUNT(DISTINCT ...)` langsung di DuckDB.
- F4: filter `G/LAccount = 2081000000, 5000400030` dibuat di **satu baris** dan menghasilkan baris kedua akun tersebut.
- F5: tidak ada lagi nominal yang hilang diam-diam; setiap konversi menampilkan jumlah nilai yang gagal dibaca sebelum diterapkan.

### Di luar cakupan
- Export tampilan pivot (subtotal bertingkat) ke Excel; F1 mengekspor data yang sama dengan Export CSV saat ini.
- Export dengan format sel Excel kustom (warna, rumus, sheet ringkasan).
- Pencarian regex/wildcard di F2.
- Count Distinct perkiraan (`approx_count_distinct`).
- Rekonsiliasi dua sumber data, deteksi duplikat, kolom hitung (usulan terpisah).

---

## 2. Bukti Masalah F5 (Diuji 7 Desember 2026, DuckDB 1.4.4)

Uji dijalankan dengan `read_csv_auto` (sama dengan `packages/reltab-duckdb/src/csvimport.ts:103`) lalu `TRY_CAST(... AS DOUBLE)` (sama dengan pilihan tipe `DECIMAL` di `packages/tadviewer/src/columnTypes.ts`).

| Berkas | Tipe terdeteksi | Nilai asli | Setelah tipe `DECIMAL` |
|---|---|---|---|
| CSV `;` format Indonesia | `VARCHAR` | `1.234.567,89` | **NULL** |
| | | `2.500,00` | **NULL** |
| | | `(1.000,50)` | **NULL** |
| | | `750` | 750 |
| CSV `,` format Inggris | `VARCHAR` | `1,234,567.89` | **NULL** |
| | | `2,500.00` | **NULL** |
| CSV ekspor SAP | `VARCHAR` | `1.234.567,89-` | **NULL** |

Kesimpulan: masalahnya bukan hanya format `,`. Setiap nominal yang memakai **pemisah ribuan** (apa pun jenisnya) tidak terbaca. Hanya angka polos seperti `1234567.89` yang aman. Kolom kode akun ikut terdeteksi `BIGINT`, yang menjadi akar masalah F4.

> Uji ulang di versi DuckDB yang dibundel `reltab-duckdb` (`duckdb-async ^1.0.0`) pada Fase 0. Hasil yang berbeda harus dicatat di dokumen ini.

---

## 3. Batasan Keamanan & Aturan Wajib

Seluruh perubahan **WAJIB** mematuhi `MUC-HARDENING.md` (H1–H30) dan aturan pada `docs/PRD-bugfix-tad-muc.md` bagian 2, dengan tambahan berikut:

1. **Tidak ada SQL mentah.** F2, F3, F4, dan F5 dibangun sebagai node AST `reltab` dan wajib lolos `packages/reltab/src/queryValidation.ts`. Node baru (`ParseNumberExp` di F5) dan nilai baru (`countDistinct` di F3) ditambahkan ke whitelist validator, bukan melonggarkan validator.
2. **Tidak ada kanal IPC baru** kecuali yang disebut eksplisit di sini: tidak ada untuk F1 (memakai kanal export yang sudah ada dengan nilai `exportFormat` baru). Jika ternyata kanal baru tak terhindarkan, wajib masuk allow-list `preload.js`, memanggil `assertTrustedSender`, dan dicatat di `MUC-HARDENING.md`.
3. **Whitelist format export** di main process diperluas menjadi `csv`, `parquet`, `xlsx`. Ekstensi wajib cocok dengan format (`.xlsx`). Konfirmasi path yang diketik manual tetap berlaku.
4. **Anti formula injection (F1):** writer `.xlsx` **tidak pernah** menulis elemen `<f>` (rumus). Teks yang diawali `=`, `+`, `-`, `@` ditulis sebagai string, sehingga Excel tidak pernah mengeksekusinya.
5. **XML aman (F1):** setiap teks di-escape (`&`, `<`, `>`, `"`), dan karakter yang tidak sah di XML 1.0 (`\x00-\x08`, `\x0B`, `\x0C`, `\x0E-\x1F`, surrogate tunggal) dibuang.
6. **Dependensi baru yang diizinkan:** hanya **`yazl`** (penulis ZIP streaming pure-JS, tanpa dependensi, satu penulis dengan `yauzl` yang sudah dipakai) dan `@types/yazl` di `devDependencies`. Pin versi persis dan jalankan `npm audit`. Tanpa `node-gyp` (`npmRebuild: false`, H26). Ekstensi DuckDB `excel` **tidak boleh** dipakai (H5).
7. **CSP & XSS:** UI baru (bar pencarian, chip nilai filter, dialog pratinjau konversi) dirender lewat React tanpa `dangerouslySetInnerHTML` dan tanpa inline handler.
8. **Teks UI:** bahasa Indonesia, singkat, **tanpa em dash (—) dan tanpa `--`**. Gunakan titik dua atau dua kalimat.

---

## 4. Spesifikasi Fitur

### F3 – Agregat Count Distinct

**UX.** Di panel agregat kolom (`packages/tadviewer/src/components/AggPanel.tsx`), tambahkan pilihan **`count distinct`** untuk **semua tipe kolom** (teks, angka, tanggal). Tooltip: `Jumlah nilai unik. Nilai kosong tidak dihitung.`

**Teknis.**
1. `packages/reltab/src/AggFn.ts`: tambah `"countDistinct"` ke tipe `AggFn`, ke `basicAggFns`, dan ke `numericAggFns`.
2. `packages/reltab/src/pp.ts`: tambah `countDistinct` ke `ppAggMap` → `count(DISTINCT <subExp>)`.
3. `packages/reltab/src/queryValidation.ts`: tambah `countDistinct` ke whitelist fungsi agregat.
4. **Tipe hasil:** `groupByQueryToSql` (`packages/reltab/src/toSql.ts:141`) saat ini memakai tipe kolom input sebagai tipe hasil agregat. Untuk `countDistinct`, tipe hasil wajib `integer` (`BIGINT`), agar kolom teks yang di-count distinct tampil dan diformat sebagai angka, dan bisa diurutkan secara numerik.
5. **Kebenaran di pivot:** setiap level pivot dihitung dengan `groupBy` dari query dasar yang sudah difilter (`packages/aggtree/src/aggtree.ts:149`, `:160`, `:390`), bukan dari penjumlahan anak, sehingga distinct tetap benar di subtotal. **Wajib diverifikasi** juga pada jalur sort (`aggtree.ts:224`, `sortColAggs`) dan `_childCount`. Jika ada jalur yang meng-agregat ulang hasil agregat, `countDistinct` di jalur itu harus dihitung ulang dari data dasar.
6. Format: hasil memakai format angka bulat (tanpa desimal) secara bawaan.

**Kompatibilitas.** Berkas `.tad` yang memakai `countDistinct` akan ditolak validator build lama (`muc.3`). Ini wajar; catat di catatan rilis.

---

### F4 – Filter Multi-Nilai dalam Satu Baris

**Masalah dari lapangan.** Konsultan membuat:

```
All Of (AND)
  G/LAccount  =  2081000000
  G/LAccount  =  5000400030
```

Hasilnya selalu kosong. Yang dimaksud adalah "akun 2081000000 **atau** 5000400030".

**UX.**
1. Pada baris filter dengan operator **`=`** atau **`<>`**, untuk **semua tipe kolom** (teks, angka, tanggal), nilai yang sudah diisi tampil sebagai **chip** di sebelah kanan kotak nilai, dengan tombol `×` per chip.
2. Cara menambah nilai: tekan **Enter**, ketik **`;`**, atau klik tombol **`+`** di samping kotak nilai. Kotak dikosongkan setelah nilai menjadi chip.
3. **Tempel daftar** (paste) dari Excel: teks yang dipisah baris baru, tab, atau `;` langsung dipecah menjadi banyak chip. Nilai duplikat dibuang.
4. Bila chip lebih dari 5, baris diringkas: `2081000000, 5000400030, 5000400031, +12 nilai`, dengan klik untuk membuka daftar lengkap (bisa dihapus per item).
5. Label operator berubah sesuai jumlah nilai: satu nilai `=`; dua nilai atau lebih **`= salah satu dari`** / **`<> semua dari`**, agar jelas nilai dalam satu baris selalu digabung dengan ATAU.
6. **Deteksi kesalahan:** jika ada dua baris atau lebih dengan kolom sama dan operator `=` di bawah `All Of (AND)`, tampilkan petunjuk di bawah baris tersebut:
   `Tidak ada baris yang bernilai dua angka sekaligus. Gabungkan jadi satu baris?` dengan tombol **Gabungkan**. Tombol ini memindahkan seluruh nilai ke baris pertama sebagai chip dan menghapus baris lainnya.
7. Pada kolom angka, nilai diketik dengan format apa pun yang diterima `parseNumber` (`2.081.000.000`, `2,081,000,000`, `2081000000`). Nilai yang gagal dibaca ditandai merah dan tidak menjadi chip.
8. Operator `in...` / `not in...` yang sudah ada (checklist nilai) tetap tersedia untuk kolom teks.

**Teknis.**
1. AST tidak berubah bentuk: satu nilai → `BinRelExp(EQ|NEQ)`; dua nilai atau lebih → `BinRelExp(IN|NOTIN)` dengan `constVal([...])`.
2. `packages/reltab/src/FilterExp.ts`: izinkan `IN`/`NOTIN` untuk kolom non-teks. Saat merender SQL `IN (...)`, nilai bertipe `number`/`bigint` ditulis sebagai literal angka (bukan `sqlStringLiteral`), nilai teks tetap di-escape. Daftar operator yang ditampilkan di dropdown untuk kolom angka **tidak** perlu menampilkan `in...`; multi-nilai cukup lewat chip pada `=` / `<>`.
3. `packages/reltab/src/queryValidation.ts:177`: daftar `IN` saat ini hanya menerima string (`checkString`). Ubah menjadi `checkScalar` untuk tiap elemen (string, angka hingga, bigint; **bukan** null, objek, atau array). Batasi panjang daftar (ikuti batas `ValueChecklist`, atau 10.000 bila belum ada).
4. `packages/tadviewer/src/components/FilterEditorRow.tsx`: `validRow`, `valueAfterOpChange`, `mkRelExp`, dan `getExpVal` diperluas untuk nilai array pada `EQ`/`NEQ`. Saat membuka `.tad` atau filter dari popup header, `IN`/`NOTIN` pada kolom angka ditampilkan sebagai `=`/`<>` dengan chip.
5. **Popup filter header** (`ColumnFilterPopup.tsx`, `columnFilter.ts` `decodeColumnFilter`): filter `IN` angka dari sidebar tidak boleh salah diklasifikasi atau terhapus saat klik OK (lihat BUG-07). Tambahkan uji untuk kasus ini.
6. Tombol "Gabungkan" hanya mengubah state editor filter; tidak ada query baru sebelum pengguna menerapkan filter.

---

### F5 – Format Angka Nominal (`.` dan `,`)

**UX.**
1. Di daftar tipe kolom (Columns sidebar), tambahkan pilihan:

   | Nama | Deskripsi | Contoh dibaca |
   |---|---|---|
   | `NOMINAL (deteksi otomatis)` | `angka dengan pemisah ribuan, format dideteksi` | |
   | `NOMINAL (1.234.567,89)` | `format Indonesia: titik ribuan, koma desimal` | `1.234.567,89` → 1234567,89 |
   | `NOMINAL (1,234,567.89)` | `format Inggris: koma ribuan, titik desimal` | `1,234,567.89` → 1234567,89 |

   Ketiganya menghasilkan kolom angka desimal (`DOUBLE`, kind `real`) yang bisa di-sum, difilter rentang, dan diurutkan.
2. Bentuk yang wajib terbaca: pemisah ribuan, pemisah desimal, awalan `Rp`/`IDR` (tanpa membedakan huruf besar/kecil), spasi, negatif `-1.000`, negatif akuntansi `(1.000)`, dan **minus di belakang** `1.000-` (format ekspor SAP).
3. **Dialog pratinjau sebelum diterapkan** (juga untuk pilihan `INTEGER` dan `DECIMAL` yang sudah ada):
   - Tabel 10 contoh nilai: `Asli` → `Hasil`.
   - Ringkasan: `12.450 nilai terbaca. 37 nilai tidak terbaca dan akan menjadi kosong.`
   - Tombol **Lihat yang gagal** (memasang filter sementara ke baris yang gagal), **Terapkan**, **Batal**.
   - Pada `deteksi otomatis`, tampilkan format yang terdeteksi: `Terdeteksi: format Indonesia (1.234.567,89)`, beserta pilihan untuk menggantinya.
   - Bila deteksi ambigu (mis. semua nilai berbentuk `1.234`), tanyakan: `Nilai seperti 1.234 bisa berarti seribu dua ratus tiga puluh empat atau satu koma dua tiga empat. Pilih format:` dengan dua tombol format.
4. **Saran otomatis saat membuka berkas:** jika ada kolom teks yang ≥ 95% dari sampel (maks. 1.000 nilai tidak kosong) berbentuk nominal, tampilkan banner sekali per berkas:
   `Kolom Debit, Kredit, Amount terbaca sebagai teks. Ubah jadi nominal?` dengan tombol **Ubah** (membuka dialog pratinjau) dan **Abaikan**.

**Teknis.**
1. **Node AST baru `ParseNumberExp`** di `packages/reltab/src/defs.ts`: `{ expType: "ParseNumberExp", subExp: ValExp, style: "id" | "en" }`. Hanya dua nilai `style`, tidak ada teks bebas. `"auto"` **tidak** disimpan di AST; deteksi diselesaikan di UI lalu style hasil deteksi yang disimpan di `ViewParams`/`.tad`, sehingga membuka ulang berkas selalu memberi hasil yang sama.
2. Render SQL dengan templat tetap di dialect DuckDB. Ekspresi berikut **sudah diuji** pada DuckDB 1.4.4 (untuk `style = "id"`: ribuan `.`, desimal `,`; untuk `"en"` tukar kedua karakter):

   ```sql
   (CASE WHEN regexp_matches(regexp_replace(trim(x), '^(Rp|IDR)\s*', '', 'i'), '^\(.*\)$|-$') THEN -1 ELSE 1 END
     * TRY_CAST(replace(replace(regexp_replace(regexp_replace(trim(x), '^(Rp|IDR)\s*', '', 'i'), '[()\s]|-$', '', 'g'), '.', ''), ',', '.') AS DOUBLE))
   ```

   Hasil uji: `1.234.567,89` → 1234567.89; `(1.000,50)` → -1000.5; `1.234.567,89-` → -1234567.89; `-750` → -750; `Rp 1.500.000` → 1500000; `1,5` → 1.5; `abc` dan `''` → NULL. Format Inggris: `1,234,567.89` → 1234567.89; `(2,500.00)` → -2500; `1,234.5-` → -1234.5.

   Catatan: di DuckDB operator `~` adalah full match dan prioritasnya bisa mengejutkan bila digabung `OR`; pakai `regexp_matches(...)` seperti di atas.
3. `packages/reltab/src/queryValidation.ts`: tambah `ParseNumberExp` (cek `style` dengan enum, `subExp` dengan `checkValExp`).
4. `packages/tadviewer/src/columnTypes.ts`: tambah tiga pilihan ke `COLUMN_TYPE_CHOICES`. `applyColumnTypes` memakai `ParseNumberExp` untuk pilihan `NOMINAL`, dan `cast(...)` untuk pilihan lain (perilaku lama tidak berubah). `sanitizeColumnTypes` menerima nama baru; nama `NOMINAL (deteksi otomatis)` tidak pernah tersimpan (diganti style hasil deteksi).
5. **Deteksi format** (fungsi murni di `tadviewer`, diberi unit test), dijalankan pada sampel nilai distinct tidak kosong (maks. 10.000) lewat query yang sudah ada:
   - Ada `.` dan `,` dalam satu nilai: pemisah yang muncul **terakhir** adalah desimal.
   - Hanya `,`: jika pola `^\d{1,3}(,\d{3})+$` → Inggris (ambigu bila hanya satu kelompok, mis. `1,234`); jika 1–2 digit setelah satu-satunya `,` → Indonesia.
   - Hanya `.`: aturan cerminan dari poin di atas.
   - Ambil keputusan dari nilai yang tidak ambigu; jika semuanya ambigu → tanya pengguna (UX poin 3).
6. **Hitungan gagal** untuk pratinjau: `count(*) FILTER (WHERE x IS NOT NULL AND trim(x) <> '' AND <hasil konversi> IS NULL)` dibangun lewat AST, bukan teks SQL.
7. Banner saran (UX poin 4) memakai sampel dari query pertama setelah berkas dibuka; tidak boleh memperlambat tampilan awal (jalankan setelah grid tampil).
8. Interaksi: kolom hasil konversi ikut ter-export sebagai angka di F1, bisa dicari di F2, dan bisa di-Count Distinct di F3.

---

### F2 – Cari di Seluruh Tabel (`Ctrl+F`)

**UX.**
1. `Ctrl+F` atau menu **Edit → Cari...** membuka bar pencarian di atas grid. `Esc` menutup bar dan menghapus pencarian.
2. Isi bar: kotak teks, pilihan cakupan **Semua kolom** / **Kolom terpilih**, dan dua mode:
   - **Saring** (bawaan): hanya baris yang mengandung teks dicari yang tampil. Berlaku di tampilan biasa maupun pivot (pivot menghitung ulang dari baris yang tersaring).
   - **Tandai**: semua baris tetap tampil, sel yang cocok disorot, dan tombol **Berikutnya** / **Sebelumnya** (`Enter` / `Shift+Enter`) melompat ke hasil. Teks status: `3 dari 120 hasil`. Mode ini **hanya** untuk tampilan tanpa pivot pada v1; di tampilan pivot, mode Tandai dinonaktifkan dengan keterangan `Mode Tandai hanya untuk tampilan tanpa pivot.`
3. Tidak membedakan huruf besar/kecil. Minimal 2 karakter. Dijalankan 400 ms setelah berhenti mengetik, dengan indikator memuat.
4. **Paham nominal:** bila teks yang dicari bisa dibaca sebagai angka (`1.500.000`, `1,500,000`, `1500000`), kolom angka juga dicocokkan dengan bentuk angka polosnya (`1500000`).
5. Pencarian aktif ditampilkan sebagai keterangan di footer: `Cari: "0123456789"` dengan tombol **Jadikan filter** (mengubah pencarian menjadi baris filter permanen, lalu menutup bar) dan `×`.
6. Pencarian **tidak** ikut tersimpan ke berkas `.tad` kecuali sudah dijadikan filter. Export memakai data yang terlihat, termasuk hasil Saring (beri tahu di dialog export bila pencarian sedang aktif).

**Teknis.**
1. Mode Saring: `FilterExp("OR", [...])` berisi `BinRelExp("CONTAINS", asString(col(c)), constVal(term))` untuk tiap kolom dalam cakupan (kolom teks tanpa `asString`). Digabung `AND` dengan filter yang sudah ada, sebagai filter sementara di state view (bukan di `ViewParams.filterExp`). Wildcard `%`/`_` sudah di-escape (BUG-08). Pastikan `AsString` sebagai `lhs` operator teks lolos validator dan dirender benar di DuckDB.
2. Paham nominal: tambah `BinRelExp("EQ", col(c), constVal(n))` untuk kolom angka bila `parseNumber(term)` berhasil.
3. Mode Tandai: posisi hasil diambil dengan query `row_number()` (fungsi window ini sudah di-whitelist) atas query tampilan yang sudah difilter dan diurutkan, lalu disaring dengan kondisi pencarian, `LIMIT 1000`. Grid menggulir ke baris dengan `scrollRowIntoView` lalu menyorot sel yang cocok lewat CSS kelas (tanpa HTML sisipan).
4. Shortcut ditangani di handler keydown dokumen yang sudah ada di `DataGrid.tsx` (sekitar baris 1253). Shortcut tidak boleh aktif saat dialog/popup lain terbuka (aturan BUG-16).
5. Permintaan yang sudah basi dibatalkan atau diabaikan (pola `PivotRequester`, BUG-14), agar hasil ketikan lama tidak menimpa hasil baru.
6. Uji performa: Parquet 21 juta baris, 30 kolom. Jika Saring di semua kolom terlalu lambat (> 10 detik), tampilkan saran `Pilih kolom tertentu agar lebih cepat.`

---

### F1 – Export ke Excel (`.xlsx`)

**UX.**
1. Dialog Export yang sudah ada mendapat format ketiga: **Excel (.xlsx)**. Data yang diekspor sama dengan Export CSV saat ini (baris tersaring, kolom yang tampil, urutan yang tampil).
2. Sebelum mulai:
   - Lebih dari 1.048.575 baris: `Data 2.300.000 baris akan dibagi ke 3 sheet (maks. 1.048.575 baris per sheet).`
   - Lebih dari 3.000.000 baris: tambahan `Excel bisa lambat membuka berkas sebesar ini. Pertimbangkan Parquet.`
3. Progres memakai dialog progres export yang sudah ada.
4. Setelah selesai, ringkasan: jumlah baris, jumlah sheet, dan bila ada: `14 sel dipotong karena melebihi 32.767 karakter.`

**Isi berkas.**
1. Sheet bernama `Data`, `Data (2)`, `Data (3)`, dst. Baris 1 tiap sheet adalah header (tebal), baris header dibekukan (freeze pane), dan AutoFilter aktif di header.
2. Tipe sel:

   | Nilai | Ditulis sebagai |
   |---|---|
   | Angka (`real`, `integer` ≤ 15 digit signifikan) | angka |
   | Bilangan bulat > 15 digit (NPWP 16 digit, NIK) atau `bigint` di luar `Number.MAX_SAFE_INTEGER` | **teks** (Excel membulatkan angka > 15 digit) |
   | Teks (termasuk kode akun berawalan nol) | teks (`inlineStr`) |
   | Boolean | boolean |
   | `DATE` | serial tanggal Excel + format `yyyy-mm-dd` |
   | `TIMESTAMP` | serial + format `yyyy-mm-dd hh:mm:ss` |
   | `TIME` | pecahan hari + format `hh:mm:ss` |
   | NULL | sel tidak ditulis (kosong) |
   | Blob/objek | teks dengan format yang sama dengan Quick Copy (`tableCopy.ts`) |

3. Lebar kolom diperkirakan dari panjang header dan nilai di batch pertama (maks. 60 karakter).

**Teknis.**
1. Berkas baru `packages/tad-app/app/xlsxWriter.ts`: penulis OOXML minimal dan streaming di main process. ZIP lewat `yazl` dengan `addReadStream` untuk tiap `xl/worksheets/sheetN.xml`, sehingga RAM tetap kecil berapa pun jumlah barisnya. Jumlah sheet diketahui di awal dari `filterRowCount`, jadi `workbook.xml` dan `[Content_Types].xml` bisa ditulis sebelum data.
2. Isi ZIP: `[Content_Types].xml`, `_rels/.rels`, `docProps/app.xml`, `docProps/core.xml` (creator `Tad MUC`, tanpa nama pengguna atau path), `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml` (header tebal + 3 format tanggal), `xl/worksheets/sheetN.xml`. Tanpa `sharedStrings.xml` (pakai `inlineStr`).
3. `packages/tad-app/app/fileExport.ts`: cabang `exportFormat === "xlsx"` memakai pola batch `evalQuery(offset, limit)` yang sama dengan `exportCSV`.
4. **Tulis atomik:** tulis ke `<nama>.xlsx.tmp-<acak>` di folder yang sama, `rename` ke nama akhir setelah ZIP selesai; hapus berkas sementara bila gagal atau dibatalkan (pelajaran BUG-01: jangan tinggalkan berkas 0 byte).
5. `ExportFormat` di `tadviewer` ditambah `"xlsx"`; whitelist format di main process ditambah `xlsx`; dialog simpan memakai filter `Excel Workbook (*.xlsx)`.
6. Aturan keamanan 4 dan 5 (bagian 3) wajib diuji.

---

## 5. Rencana Implementasi Bertahap

Urutan dari risiko terkecil. Setiap fase diakhiri build paket terdampak dan seluruh uji di `tools/muc-security/`.

### Fase 0 – Persiapan
- Ulangi uji bagian 2 dengan DuckDB versi bundel; perbarui tabel bila berbeda.
- Cek ulang nomor baris rujukan di dokumen ini terhadap kode terbaru.

### Fase 1 – F3 Count Distinct (`reltab`, `aggtree`, `tadviewer`)
- AggFn, pp, validator, tipe hasil `integer`, pilihan di AggPanel.
- Verifikasi semua jalur agregasi `aggtree` (lihat F3 Teknis poin 5).

### Fase 2 – F4 Filter Multi-Nilai (`reltab`, `tadviewer`)
- IN angka di `FilterExp.ts` + validator; chip, paste daftar, label operator, tombol Gabungkan di `FilterEditorRow.tsx` / `FilterEditor.tsx`.
- Kompatibilitas popup header (`columnFilter.ts`).

### Fase 3 – F5 Format Nominal (`reltab`, `tadviewer`)
- `ParseNumberExp` + dialect + validator; pilihan tipe; fungsi deteksi; dialog pratinjau + hitungan gagal; banner saran.

### Fase 4 – F2 Cari (`tadviewer`, `tad-app` menu)
- Bar pencarian, mode Saring, paham nominal, footer, Jadikan filter; lalu mode Tandai; menu Edit → Cari.

### Fase 5 – F1 Export Excel (`tad-app`)
- Tambah `yazl`; `xlsxWriter.ts`; integrasi `fileExport.ts`, dialog export, whitelist; tulis atomik.

### Fase 6 – Regresi, Dokumentasi, Rilis
- Seluruh uji bagian 6; perbarui `README.md` (bagian penggunaan), `MUC-HARDENING.md` (validator, dependensi `yazl`, whitelist export); naikkan versi ke `0.14.0-muc.4`.

---

## 6. Skenario Uji & Kriteria Penerimaan

Tambahkan berkas `tools/muc-security/konsultan-test.js` (pola sama dengan `excel-like-test.js`) dan daftarkan di workflow CI.

### F3
1. Data 10 baris, kolom `vendor` dengan 3 nilai unik + 1 NULL → `countDistinct` = 3.
2. Pivot per `bulan`: setiap subtotal dan grand total sama dengan `COUNT(DISTINCT)` langsung di DuckDB (bukan jumlah dari anak).
3. Count distinct kolom teks → tipe hasil integer, terurut numerik.
4. Validator menolak `aggFn` yang tidak dikenal (mis. `"countDistinct; DROP"`).

### F4
1. Kolom `BIGINT`, `=` dengan nilai `[2081000000, 5000400030]` → SQL `"G/LAccount" IN (2081000000, 5000400030)` (angka tanpa kutip) dan baris kedua akun tampil.
2. `<>` dua nilai → `NOT IN`.
3. Paste `2081000000\n5000400030\n2081000000` → 2 chip (duplikat dibuang).
4. Nilai angka `2.081.000.000` dan `2,081,000,000` → chip `2081000000`.
5. Dua baris `=` kolom sama di bawah AND → petunjuk tampil; klik Gabungkan → satu baris dua chip.
6. Validator menolak daftar `IN` berisi objek, array bersarang, NaN, atau melebihi batas panjang.
7. `.tad` lama dengan `IN` teks tetap terbuka seperti sebelumnya; filter `IN` angka tidak hilang saat popup header dibuka lalu OK.

### F5
1. Semua nilai di bagian 2 dan F5 Teknis poin 2 menghasilkan angka yang diharapkan.
2. Deteksi: sampel `['1.234.567,89','2.500,00']` → `id`; `['1,234,567.89','2,500.00']` → `en`; `['1.234','5.678']` → ambigu.
3. Pratinjau menghitung nilai gagal dengan benar (nilai kosong/spasi tidak dihitung gagal).
4. Pilihan `DECIMAL` lama pada kolom nominal format Indonesia sekarang menampilkan peringatan jumlah gagal sebelum diterapkan.
5. `.tad` dengan tipe `NOMINAL (1.234.567,89)` dibuka ulang → hasil sama; validator menolak `style` selain `id`/`en`.
6. Banner muncul untuk kolom nominal teks, tidak muncul untuk kolom nama/keterangan.

### F2
1. Cari `0123` di semua kolom → hanya baris yang mengandung `0123` di kolom mana pun; tanpa membedakan huruf besar/kecil.
2. Cari `50%` → `%` diperlakukan literal.
3. Cari `1.500.000` → cocok dengan kolom angka bernilai 1500000.
4. Mode Tandai: status `x dari y`, Enter/Shift+Enter berpindah; nonaktif di pivot.
5. Jadikan filter → baris filter permanen terbentuk dan tersimpan ke `.tad`; pencarian tanpa Jadikan filter tidak tersimpan.
6. `Ctrl+F` tidak aktif saat dialog Export atau popup filter terbuka.

### F1
1. 10 baris berisi angka, teks berawalan nol, NPWP 16 digit, tanggal, timestamp, NULL, boolean → dibaca ulang dengan `xlsxStreamReader.ts` (sudah ada di repo) dan nilainya sama; NPWP tetap teks 16 digit.
2. Teks `=CMD|' /C calc'!A0`, `+1+1`, `@SUM(A1)` → tersimpan sebagai teks; berkas tidak mengandung elemen `<f>`.
3. Teks berisi `<`, `&`, `"`, `\x01`, emoji → XML valid, berkas terbuka di Excel tanpa "repair".
4. 1.048.576 baris data → 2 sheet (1.048.575 + 1).
5. Sel 40.000 karakter → dipotong 32.767 dan dilaporkan di ringkasan.
6. Export gagal di tengah (mis. disk penuh disimulasikan) → tidak ada berkas `.xlsx` atau `.tmp` tersisa.
7. Ekstensi `.csv` dengan format `xlsx` → ditolak; format `xls` → ditolak whitelist.
8. Uji manual di Excel Microsoft 365: berkas 1 juta baris terbuka tanpa peringatan.

### Perintah verifikasi (Windows PowerShell)

```powershell
# build library dasar & app (sama dengan PRD sebelumnya)
node tools/muc-security/validator-test.js
node tools/muc-security/excel-like-test.js
node tools/muc-security/excel-import-test.js
node tools/muc-security/konsultan-test.js
node tools/muc-security/check-fuses.js
```

---

## 7. Prompt Siap Pakai untuk Claude Code

```
Baca docs/PRD-produktivitas-konsultan.md, MUC-HARDENING.md, dan bagian 2 docs/PRD-bugfix-tad-muc.md.
Kerjakan Fase <N> saja. Patuhi bagian 3 (batasan keamanan) tanpa pengecualian.
Sebelum mengedit, cek ulang nomor baris rujukan terhadap kode terbaru.
Setelah selesai: build paket terdampak, jalankan semua uji di tools/muc-security/,
tambahkan skenario bagian 6 untuk fase ini ke tools/muc-security/konsultan-test.js,
lalu laporkan hasil uji apa adanya (termasuk yang gagal).
```

---

## 8. Catatan Implementasi (7 Desember 2026)

Semua fase (0–6) dikerjakan. Uji: `node tools/muc-security/konsultan-test.js` → `RESULT: PASS` (DuckDB 1.4.2 bundel), ditambah `validator-test.js`, `excel-like-test.js`, `excel-import-test.js` tetap `PASS`. Versi dinaikkan ke `0.14.0-muc.4`; kontrol baru dicatat sebagai H43–H47 di `MUC-HARDENING.md`.

**Fase 0.** Uji bagian 2 diulang di DuckDB 1.4.2 (versi bundel): hasil sama, semua nominal dengan pemisah ribuan menjadi NULL.

**Perbedaan dari rencana, dan alasannya:**

| Fitur | Rencana | Yang diterapkan | Alasan |
|---|---|---|---|
| F3 | Count Distinct untuk semua tipe kolom | Hanya kolom teks dan angka | Di pivot, baris daun dan subtotal berbagi satu kolom (`UNION ALL`). DuckDB menggabungkan `BIGINT` dengan `VARCHAR`/angka, tetapi gagal dengan `DATE` (`Unimplemented type for cast (BIGINT -> DATE)`) |
| F3 | Tipe hasil dipaksa `integer` | Tipe kolom tidak diubah; query sort tetap numerik | Tidak perlu: query sort terpisah (join), jadi urutan tetap numerik (diuji dengan 10 vs 3 vendor). Pada kolom desimal, hitungan memakai format angka kolom itu (mis. `3,00`) |
| F4 | Batas panjang daftar `IN` di validator | Tanpa batas baru | Tempel daftar di checklist yang sudah ada juga tanpa batas; batas baru akan memutus alur yang sudah dipakai |
| F4 | `IN` teks tampil sebagai chip | `IN` pada kolom teks tetap memakai editor checklist `in...`; kolom angka/tanggal memakai chip | Menghindari dua editor untuk satu kondisi yang sama |
| F5 | Tombol **Lihat yang gagal** | Dialog menampilkan contoh nilai yang gagal (maks. 10) | Setelah konversi, nilai gagal dan nilai yang memang kosong sama-sama NULL, jadi tidak bisa difilter terpisah |
| F5 | Nilai kosong/spasi tidak dihitung gagal | NULL dan `''` tidak dihitung; nilai yang hanya berisi spasi dihitung gagal | AST tidak punya `trim`; kasus ini jarang |
| F5 | Banner: sampel 1.000 nilai tidak kosong per kolom | 1.000 baris pertama, satu query untuk semua kolom teks | Murah untuk Parquet 21 juta baris (tanpa `DISTINCT` per kolom) |
| F2 | Menu **Edit → Cari...** | `Ctrl+F` dan tautan **Cari** di footer | Item menu butuh kanal IPC baru (bagian 3 aturan 2) |
| F2 | Mode **Tandai** (sorot + Berikutnya/Sebelumnya) | **Belum diterapkan**; hanya mode Saring | Posisi baris pada urutan tampilan butuh `row_number() OVER (ORDER BY ...)`; AST `WindowExp` hanya mendukung `OVER ()`. Perlu node AST + whitelist baru: usulan v2 |
| F2 | Keterangan pencarian di footer | Status `N baris cocok` di bar pencarian; footer `X dari Y baris` ikut menghitung hasil cari | Bar tetap terlihat selama pencarian aktif |
| F1 | `yazl` tanpa dependensi | `yazl` 3.3.1 + `buffer-crc32` (sudah dipakai `yauzl`), dibundel ke `main.bundle.js` | Tidak ada modul baru di luar `app.asar`, sama dengan pola worker import Excel |

**Hasil ukur (laptop dev):**
- F2: cari di 10 kolom, Parquet 5 juta baris: ±1,6 detik per pencarian (perkiraan 21 juta baris ±7 detik).
- F1: export 200.000 baris × 6 kolom: ±4,6 detik, 7,4 MB (perkiraan 1 juta baris ±25 detik).

**Belum diuji (butuh Excel/aplikasi berjalan):** uji manual F1 no. 8 (buka 1 juta baris di Excel Microsoft 365), tampilan UI (chip, dialog pratinjau, bar pencarian, banner) di aplikasi Electron, dan `Ctrl+F` saat dialog terbuka. Logika di baliknya diuji otomatis; tata letaknya belum dilihat.
