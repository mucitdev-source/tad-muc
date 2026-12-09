# PRD – TAD MUC: Tanggal Serial Excel Terbaca sebagai `DATE`

| Atribut | Nilai |
|---|---|
| **Repositori** | `https://github.com/mucitdev-source/tad-muc` |
| **Branch** | `muc-hardening` |
| **Commit Basis** | `d704988` (versi build `0.14.0-muc.4`) |
| **Versi Hasil** | `0.14.0-muc.5` |
| **Tanggal** | 9 Desember 2026 |
| **Dokumen Referensi** | `docs/PRD-excel-import.md` (aturan tipe 4.3), `docs/PRD-produktivitas-konsultan.md` (F5), `MUC-HARDENING.md` (H48) |

---

## 1. Latar Belakang

Berkas `01. GL VS TB JAN 2025_gabungan.parquet` (3.874.442 baris dari 6 sheet, 2 workbook) adalah hasil *Import Data from Excel*. Hasil pemeriksaannya:

- **Nominal aman.** Ketiga kolom amount bertipe angka, tidak ada yang kosong, debit-kredit seimbang per sheet dan per dokumen, dan tidak ada nilai yang bergeser ×1000 atau salah baca format Indonesia/Inggris.
- **Tanggal tidak terbaca.** `Document Date` dan `Posting Date` bertipe `VARCHAR`. Isinya campuran `2024-12-31` dan nomor seri Excel seperti `45657`.

Penyebabnya, sebagian sheet menyimpan tanggal dengan format tanggal, sedangkan sheet lain menyimpannya sebagai angka biasa (format *General*):

| Sheet | Isi `Document Date` |
|---|---|
| Data Pajak 1 - 10 Jan 25, Data Pajak 11-20 Feb 25 | angka serial (`45657`) |
| Data Pajak 11-20 Jan 25, 21-31 Jan 25, 1-10 Feb 25, 21-28 Feb 25 | tanggal berformat (`2024-12-31`) |

Ada dua masalah yang terlihat oleh pengguna:

1. **Saat import**, aturan 5a melihat kolom berisi angka dan tanggal sekaligus, menganggapnya konflik tipe, lalu menjadikannya `VARCHAR`. Filter rentang tanggal, urutan, dan pivot per bulan jadi tidak bisa dipakai.
2. **Saat tipe kolom diubah ke `DATE`** di sidebar *Columns*, `TRY_CAST('45657' AS DATE)` menghasilkan `NULL`, sehingga nilai dari sheet serial tampil **kosong**.

## 2. Tujuan

1. Kolom tanggal yang sebagian sheetnya berisi serial Excel di-import sebagai `DATE` (atau `TIMESTAMP` bila ada jam), dengan nilai yang benar.
2. Mengubah tipe kolom ke `DATE`/`DATETIME` di viewer juga membaca serial Excel, sehingga berkas lama (hasil muc.4) bisa diperbaiki tanpa import ulang.
3. Tidak ada nilai lain yang ikut berubah menjadi tanggal. Aturan *zero data loss* (5a) tetap berlaku.

## 3. Ruang Lingkup

**Termasuk:**
- Serial Excel sistem 1900, baik bilangan bulat (tanggal) maupun pecahan (tanggal + jam, khusus `DATETIME`).
- Serial yang tersimpan sebagai teks (`'45657'`) maupun angka (`45657`).

**Tidak termasuk (nilai tetap kosong/`VARCHAR` seperti sebelumnya):**
- Teks tanggal lokal `dd/mm/yyyy`, `dd.mm.yyyy`, dan `20240131` (`yyyymmdd`).
- Serial di luar 1950–2100 (`18264`–`73415`), baik saat import maupun saat mengubah tipe di viewer. Angka seperti `2024` (tahun) atau `61` tetap kosong/`VARCHAR`.
- Workbook sistem tanggal 1904 (Mac) dalam aturan import baru. Sel berformat tanggal di workbook 1904 tetap terbaca seperti sebelumnya.
- Serial pecahan (tanggal + jam) tanpa format, dalam aturan import.

## 4. Spesifikasi

### 4.1 Import Data from Excel: aturan tipe

`ColumnTypeStats` mendapat penghitung baru, `serialDateCount`: jumlah sel bilangan bulat yang nilainya serial tanggal 1950-01-01 s.d. 2100-12-31 (`18264`–`73415`). Sel dihitung hanya bila workbook memakai sistem 1900.

Tambahan aturan pada `resolveType` (sebelum pemeriksaan konflik kategori, PRD excel-import 4.3 langkah 3):

> Jika kolom berisi tanggal (`dateCount + timestampCount > 0`), tidak ada boolean, tidak ada angka desimal, **semua** bilangan bulatnya adalah serial tanggal (`intCount === serialDateCount`), dan **minimal 1/3** sel tanggal/serialnya adalah tanggal berformat (`intCount <= 2 × (dateCount + timestampCount)`) → **`DATE`**, atau **`TIMESTAMP`** bila ada nilai bertimestamp.
>
> Bila tanggal berformat kurang dari 1/3 (mis. kolom nomor dokumen `30001`, `45001` dengan satu sel bertanggal), kolom tetap **`VARCHAR`** dengan alasan *"angka mirip serial tanggal (Nx) jauh lebih banyak dari tanggal berformat (Mx)"* di pratinjau pemetaan kolom dan di Ringkasan Import (kolom Alasan). Nilainya tidak berubah. Bila kolom itu memang tanggal, ubah tipenya ke `DATE` di viewer (4.2).
>
> Ambang 1/3: data nyata di bagian 1 (4 dari 6 sheet berformat) dan fixture uji 5 (1 tanggal berformat : 2 serial) tetap `DATE`, sedangkan kolom yang sebagian besar angka dengan satu-dua tanggal tidak berubah diam-diam.

Workbook sistem 1904 tidak menghitung serial, baik di pratinjau (`sampleStatsFor`, lewat `SheetScan.date1904`) maupun saat import, sehingga tipe di pratinjau sama dengan hasil import.

Saat penggabungan, kolom `DATE`/`TIMESTAMP` yang punya bilangan bulat dikonversi dengan:

```sql
CAST(CASE WHEN regexp_full_match(col, '[0-9]+')
          THEN DATE '1899-12-30' + CAST(col AS INTEGER)
          ELSE CAST(col AS <tipe>) END AS <tipe>)
```

Kolom tetap `VARCHAR` bila di antara tanggalnya ada angka lain (mis. `1000`), angka desimal, teks, atau error Excel.

| Berkas | Perubahan |
|---|---|
| `packages/tad-app/app/excel/excelTypes.ts` | field `serialDateCount` |
| `packages/tad-app/app/excel/excelTypes.ts` | field `SheetScan.date1904` |
| `packages/tad-app/app/excel/excelShared.ts` | `SERIAL_DATE_MIN/MAX`, `addToStats(..., date1904)`, `sampleStatsFor(..., date1904)`, `mergeStats`, aturan baru di `resolveType` (ambang 1/3) |
| `packages/tad-app/app/excel/xlsxStreamReader.ts` | `date1904` workbook diteruskan ke `addToStats` dan disimpan di `SheetScan` |
| `packages/tad-app/app/excel/excelImportOrchestrator.ts` | ekspresi konversi serial saat merge; `date1904` diteruskan ke `sampleStatsFor` |
| `docs/PRD-excel-import.md` | pengecualian ditambahkan di aturan 4.3 |

### 4.2 Ubah tipe kolom di viewer (`DATE` / `DATETIME`)

`CastExp` dengan `safe: true` ke `DATE` atau `TIMESTAMP` sekarang dirender sebagai:

```sql
COALESCE(TRY_CAST(x AS DATE), <excelSerialSql(x, 'DATE')>)
```

`DuckDBDialect.excelSerialSql` adalah templat SQL tetap. Inputnya hanya SQL kolom dan nama tipe yang sudah divalidasi:
- nilai di-`trim` dan dibaca sebagai teks;
- dikonversi hanya bila cocok dengan `[0-9]{5}(\.[0-9]+)?` dan nilainya di rentang serial import, `18264` ≤ n < `73416` (1950-01-01 s.d. 2100-12-31). Teks `'2024'`, angka `2024`, `61`, atau `100000` menjadi `NULL` dan dihitung sebagai gagal di pratinjau konversi (H47);
- `DATE` = `DATE '1899-12-30' + floor(serial)`;
- `TIMESTAMP` = `TIMESTAMP '1899-12-30 00:00:00' + serial × 86.400.000.000 µs` (dibulatkan).

Tidak ada node AST baru dan tidak ada field baru di query yang diserialisasi, jadi validator (`queryValidation.ts`) dan format berkas `.tad` tidak berubah. Pratinjau konversi (H47) otomatis memakai ekspresi yang sama.

| Berkas | Perubahan |
|---|---|
| `packages/reltab/src/dialect.ts` | hook opsional `excelSerialSql` |
| `packages/reltab/src/dialects/DuckDBDialect.ts` | implementasi `excelSerialSql` |
| `packages/reltab/src/defs.ts` | `CastExp` aman ke `DATE`/`TIMESTAMP` memakai `COALESCE` |

## 5. Keamanan

- Tidak ada input pengguna baru yang masuk ke teks SQL. Nama kolom tetap lewat `quoteCol`, dan nama tipe tetap dari whitelist `COLUMN_TYPE_CHOICES`.
- Aturan *zero data loss* tetap berlaku. Konversi serial → tanggal hanya diterapkan bila **semua** angka di kolom lolos rentang serial dan minimal 1/3 selnya tanggal berformat, dan konversinya bisa dibalik (tanggal ↔ serial).
- Dicatat sebagai **H48** di `MUC-HARDENING.md`.

## 6. Pengujian & Kriteria Penerimaan

| # | Skenario | Hasil yang diharapkan | Test |
|---|---|---|---|
| 1 | `resolveType`: tanggal + serial | `DATE` | `excel-import-test.js` (unit) |
| 2 | `resolveType`: tanggal + serial + angka lain / desimal | `VARCHAR` | `excel-import-test.js` (unit) |
| 3 | `resolveType`: hanya bilangan bulat (tanpa tanggal) | tetap `BIGINT` | `excel-import-test.js` (unit) |
| 4 | `addToStats`: `45657` dihitung, `1000` tidak, workbook 1904 tidak | `serialDateCount = 1` | `excel-import-test.js` (unit) |
| 4a | `resolveType`: 1 tanggal + 3 serial (di bawah 1/3) | `VARCHAR` + alasan | `excel-import-test.js` (unit) |
| 4b | `sampleStatsFor` workbook 1904 | `serialDateCount = 0` | `excel-import-test.js` (unit) |
| 5 | Import 1 workbook: sheet `Fmt` (tanggal berformat) + sheet `Raw` (serial General) | `Posting Date` = `DATE`, nilai `2024-12-31`, `2025-01-01`, `2024-01-31`; `Amount` tetap `BIGINT` | `excel-import-test.js` (end-to-end) |
| 5a | Import kolom nomor dokumen `30001`, `30002`, `45001` + 1 sel bertanggal | `VARCHAR`, nilai tidak berubah, alasan tercatat di Ringkasan Import | `excel-import-test.js` (end-to-end) |
| 5b | Import workbook 1904: tanggal berformat + angka `45657` | tipe pratinjau = tipe hasil import (`VARCHAR`) | `excel-import-test.js` (end-to-end) |
| 6 | Viewer: teks `'45657'`, angka `45657`, `'45657.5'` → `DATE`/`DATETIME` | `2024-12-31`, `2024-12-31`, `2024-12-31 12:00` | `excel-like-test.js` |
| 7 | Viewer: `'2025-01-01'` dan `'2025-01-01 08:00:00'` | tetap terbaca | `excel-like-test.js` |
| 8 | Viewer: `'20240131'`, `60`, `'abc'`, `NULL` | kosong (NULL), tidak error | `excel-like-test.js` |
| 8a | Viewer: `'2024'`, `2024`, `'61'`, `100000`, `18263`, `73416` | kosong (NULL); pratinjau konversi menghitungnya gagal | `excel-like-test.js` |
| 9 | Data nyata: `Document Date` di berkas gabungan → `DATE` | 3.874.442 / 3.874.442 terkonversi (2019-02-04 s.d. 2202-12-24) | manual |

Hasil: `excel-import-test.js`, `excel-like-test.js`, `validator-test.js`, `konsultan-test.js` → `RESULT: PASS`. `check-fuses.js` pada `release/win-unpacked/Tad.exe` → `RESULT: PASS`.

## 7. Catatan Data

Berkas sumber berisi tanggal tahun **2202** (mis. `2202-12-24`) di sheet bertanggal format. Itu nilai asli Excel, kemungkinan salah ketik untuk 2022, dan tidak diubah oleh importer.

## 8. Rilis

- Versi `packages/tad-app/package.json`: `0.14.0-muc.4` → `0.14.0-muc.5`.
- Berkas `.parquet` hasil muc.4 bisa langsung diperbaiki dengan mengubah tipe kolom ke `DATE` di viewer (4.2). Import ulang dengan muc.5 menghasilkan kolom `DATE` secara otomatis (4.1).
