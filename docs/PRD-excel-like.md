# PRD – TAD MUC: Filter per Kolom & Quick Copy ala Excel

Tanggal: 4 Desember 2026

## Latar belakang dan tujuan

Tim Tax Dispute perlu membuka berkas data yang terlalu besar untuk Excel (di atas 1.048.576 baris), lalu memfilter dan memindahkan hasilnya ke Excel. TAD MUC sudah bisa membuka berkas besar karena memakai DuckDB, tetapi cara memfilter dan menyalin data masih berbeda dari kebiasaan pengguna Excel.

PRD ini mengusulkan tiga perubahan pada fork [mucitdev-source/tad-muc](https://github.com/mucitdev-source/tad-muc) (branch `muc-hardening`, versi `0.14.0-muc.3`):

1. Filter dipindah ke header setiap kolom, seperti AutoFilter Excel.
2. Satu filter bisa memilih beberapa nilai sekaligus (mis. akun "Biaya" dan "Sales").
3. Tombol di pojok kiri atas tabel, plus shortcut, untuk menyalin tabel beserta header agar langsung bisa di-paste ke Excel.

Ukuran keberhasilan: pengguna bisa memfilter dua akun dan menempelkan hasilnya ke Excel dalam kurang dari 30 detik, tanpa membuka panel samping.

Di luar cakupan: mengubah data (TAD tetap read-only), rumus ala Excel, dan versi web (`tadweb-app`).

## Temuan dari kode saat ini

Sebagian kebutuhan sudah ada di TAD, tetapi tersembunyi atau terbatas. Hasil pemeriksaan kode (commit `de11cbf`):

| Kebutuhan | Kondisi sekarang | Berkas | Celah |
| --- | --- | --- | --- |
| Filter multi-nilai | **Sudah ada.** Operator `in...` dan `not in...` dengan pilihan banyak nilai (react-select `isMulti`) | `packages/tadviewer/src/components/FilterEditorRow.tsx` | Daftar nilai hanya 50 teratas (`evalQuery(dq, 0, 50)`); tidak ada "Select All", jumlah baris, atau pencarian yang jelas |
| Gabungan filter AND/OR | Sudah ada pilihan AND/OR untuk seluruh baris filter | `FilterEditor.tsx` | "akun = biaya AND akun = sales" selalu menghasilkan 0 baris, karena satu sel tidak bisa bernilai dua-duanya. Yang benar OR, atau `in...` |
| Filter di header kolom | Belum ada. Filter hanya di panel samping. Header grid sudah punya baris tambahan (dipakai histogram) | `DataGrid.tsx` (SlickGrid `slickgrid-es6` 3.0.3) | Perlu ikon dan popup filter per kolom |
| Copy | Ctrl+C menyalin **sel yang diblok saja**, tanpa header | `DataGrid.tsx` fungsi `copySelectedRange` | Hanya baris yang sudah dimuat di layar (`PagedDataView`) yang ikut tersalin; baris di luar halaman kosong |
| Batas clipboard | Proses utama menolak teks di atas 64 juta karakter | `packages/tad-app/app/ipcSecurity.ts` `MAX_CLIPBOARD_CHARS` | Copy seluruh tabel besar akan gagal diam-diam |
| Export | Sudah ada **File → Export Filtered CSV...** | `tad-app/app/appMenu.ts` | Jalur cadangan untuk data yang terlalu besar untuk clipboard |

Artinya, fitur 2 sebagian besar adalah pekerjaan tampilan, bukan logika query baru. Validator query hasil hardening (H8) sudah mengizinkan operator `IN`/`NOTIN`.

## Fitur 1: Filter di header kolom

Setiap header kolom mendapat ikon corong (▼) yang membuka popup filter, mirip AutoFilter Excel. Panel filter di sidebar tetap ada untuk filter lanjutan.

Perilaku yang diminta:

1. Klik ikon ▼ di header → muncul popup di bawah kolom tersebut.
2. Isi popup bergantung tipe kolom:
   - Teks: kotak cari + daftar nilai unik dengan centang (lihat Fitur 2).
   - Angka: operator (=, ≠, >, ≥, <, ≤, antara) + nilai.
   - Tanggal: dari–sampai.
   - Semua tipe: "Kosong" / "Tidak kosong" (`IS NULL` / `IS NOT NULL`).
3. Tombol **OK**, **Batal**, dan **Hapus filter kolom ini**.
4. Kolom yang sedang difilter ditandai ikon berbeda (mis. corong terisi).
5. Filter antar-kolom digabung dengan AND (seperti Excel). Filter dari sidebar tetap berlaku dan ditampilkan sinkron.
6. Footer menampilkan "X dari Y baris" setelah filter.

Kriteria penerimaan:

- [ ] Ikon filter tampil di semua kolom, termasuk saat pivot aktif (atau dinonaktifkan dengan jelas di mode pivot).
- [ ] Filter yang dibuat dari header muncul juga di panel Filter sidebar, dan sebaliknya.
- [ ] Filter tersimpan saat workspace `.tad` disimpan dan dibuka ulang.
- [ ] Klik ikon tidak memicu sort kolom.

Catatan teknis: SlickGrid punya plugin `HeaderButtons`/`HeaderMenu`; perlu dicek apakah tersedia di `slickgrid-es6` 3.0.3. Jika tidak, ikon dirender lewat `onHeaderCellRendered` dan popup memakai `Popover2` dari Blueprint yang sudah dipakai aplikasi. Filter disimpan ke struktur `FilterExp` yang sama dengan sidebar, jadi tidak perlu jalur query baru.

## Fitur 2: Filter banyak nilai sekaligus

Di popup header kolom teks, pengguna mencentang beberapa nilai sekaligus; di belakang layar ini menjadi satu kondisi `nama_akun IN ('Biaya', 'Sales')`.

**Pemisah tidak boleh spasi.** "biaya sales" tidak bisa dibedakan dari satu akun bernama "Biaya Sales". Nama akun hampir selalu berisi spasi. Jadi input multi-nilai memakai:

1. **Checklist** nilai unik (cara utama, seperti Excel), dengan kotak cari yang menyaring daftar.
2. **Tempel daftar**: pengguna menempelkan beberapa nilai, satu per baris (mis. hasil copy satu kolom dari Excel). Titik koma `;` boleh sebagai pemisah alternatif.

Perilaku yang diminta:

- "(Pilih semua)" dan "(Pilih semua hasil pencarian)" di atas daftar.
- Jumlah baris per nilai ditampilkan di samping nilai, mis. "Biaya Gaji (12.408)".
- Daftar nilai dimuat bertahap (scroll), bukan dibatasi 50 seperti sekarang. Batas tampilan awal 1.000 nilai; sisanya lewat pencarian.
- Pencarian tidak peka huruf besar/kecil, cocok sebagian (`contains`).
- Opsi "Kecualikan nilai terpilih" memakai operator `NOTIN` yang sudah ada.
- Nilai kosong (NULL) tampil sebagai "(Kosong)" dan bisa dicentang.

Kriteria penerimaan:

- [ ] Mencentang "Biaya" dan "Sales" menghasilkan baris yang sama dengan filter `in...` di sidebar dengan dua nilai itu.
- [ ] Menempelkan 200 nama akun dari Excel (satu per baris) menghasilkan filter `IN` 200 nilai.
- [ ] Kolom dengan 1 juta nilai unik tetap responsif (popup terbuka di bawah 2 detik pada berkas uji).

## Fitur 3: Quick copy tabel beserta header

Tombol kecil di pojok kiri atas grid menyalin **seluruh hasil yang sedang tampil** (setelah filter, sort, dan kolom tersembunyi) beserta header, dalam format tab-separated yang langsung bisa di-paste ke Excel.

Shortcut:

| Shortcut | Aksi |
| --- | --- |
| Ctrl+A lalu Ctrl+C | Ctrl+A memblok seluruh tabel; Ctrl+C berikutnya menyalin semua baris + header |
| Ctrl+Shift+C | Langsung "Copy tabel + header" tanpa memblok dulu |
| Ctrl+C (blok sebagian) | Tetap seperti sekarang; ditambah opsi menu klik kanan "Copy dengan header" |

Perilaku yang diminta:

1. Data diambil ulang lewat query ke DuckDB untuk semua baris hasil filter, **bukan** dari baris yang sedang dimuat di layar (`PagedDataView`).
2. Header memakai nama tampilan kolom (display name), sesuai yang terlihat di grid.
3. Nilai disalin mentah (angka tanpa pemisah ribuan) agar Excel membacanya sebagai angka.
4. Notifikasi singkat setelah selesai: "12.408 baris × 9 kolom disalin".
5. Batas: jika hasil di atas **1.048.575 baris** atau perkiraan ukuran di atas `MAX_CLIPBOARD_CHARS` (64 juta karakter), tampilkan dialog "Terlalu besar untuk clipboard — gunakan Export Filtered CSV", dengan tombol yang langsung membuka Export.
6. Selama penyalinan, tampil indikator proses; aplikasi tidak boleh membeku.

Kriteria penerimaan:

- [ ] 100.000 baris × 10 kolom tersalin lengkap (jumlah baris di Excel = jumlah di footer TAD).
- [ ] Teks yang berisi tab atau baris baru tidak merusak kolom di Excel.
- [ ] Ctrl+C di dalam kotak input filter tetap menyalin teks input, bukan tabel.

Catatan: Excel otomatis membuang nol di depan (mis. NPWP, kode akun `0101`) saat paste. Untuk versi ini cukup dicatat; jangan ubah perilaku tanpa bertanya ke pengguna.

## Batasan keamanan (WAJIB)

TAD MUC adalah build yang sudah di-hardening oleh IT Support (lihat `MUC-HARDENING.md`, H1–H25). Semua perubahan wajib tidak melemahkan hardening tersebut:

- Tidak ada SQL mentah. Filter baru wajib dibangun dengan `FilterExp`/`BinRelExp` dan lolos validator `packages/reltab/src/queryValidation.ts` (H8). Nilai filter selalu sebagai konstanta, tidak pernah digabung ke string SQL.
- Renderer tetap `sandbox: true`, `contextIsolation: true`, tanpa `nodeIntegration` (H17). Copy tetap lewat kanal IPC `clipboard-write-text` (H18–H20); jangan menambah kanal IPC baru tanpa bertanya.
- CSP tidak dilonggarkan (H3). Tidak ada library dari CDN.
- Tidak ada dependensi npm baru. Pakai yang sudah ada: Blueprint 4, react-select 5, SlickGrid.
- Tetap nol koneksi keluar (H24) dan read-only (H10).
- `MAX_CLIPBOARD_CHARS` tidak diubah.
- `node tools/muc-security/validator-test.js` harus lulus setelah setiap perubahan, dan ditambah uji: nilai filter berisi `'); DROP ...` tidak menyebabkan eksekusi SQL.

## Urutan kerja

1. Fitur 3 – Quick copy.
2. Fitur 2 – Checklist multi-nilai (komponen dipakai ulang di sidebar dan popup header).
3. Fitur 1 – Filter di header kolom.
4. Uji regresi: sort, pivot, histogram kolom, buka/simpan workspace `.tad`.
