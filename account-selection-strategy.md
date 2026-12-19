# Strategi pemilihan akun pengganti Orca Boop

## Tujuan

Gunakan kuota Shared selagi tersedia karena pemakaian anggota lain bisa menguranginya sewaktu-waktu. Saat memilih antar-akun Shared, dahulukan akun yang reset 5 jamnya paling dekat. Gunakan akun Personal sebagai cadangan.

## Hasil audit

Panel dan Auto-Switch menggunakan urutan yang berbeda. Panel mendahulukan akun dengan kuota efektif di atas 20% dan menyaring pembacaan dari jendela yang sudah lewat. Auto-Switch langsung mengikuti tier dan belum memakai pemeriksaan kedaluwarsa yang sama.

Dalam simulasi, saat akun aktif tersisa 4%, panel memilih kandidat dengan sisa 80%. Auto-Switch dapat memilih akun Shared dengan sisa 6% atau akun yang waktu resetnya sudah lewat. Memilih Shared 6% bisa sesuai dengan tujuan baru selama kuotanya masih tersedia. Memilih berdasarkan pembacaan yang kedaluwarsa tetap perlu dicegah.

## Aturan pemilihan yang diusulkan

1. Saring akun yang tidak siap dipakai. Lewati akun dengan kesalahan pembacaan, status `needs_check`, atau kuota 5 jam maupun mingguan yang diketahui sudah habis. Baca ulang kuota jika waktu reset yang tercatat sudah lewat.
2. Dahulukan Shared yang lolos pemeriksaan. Urutkan berdasarkan reset 5 jam terdekat. Jika waktu reset sama, dahulukan sisa kuota 5 jam terbesar. Tempatkan akun dengan waktu reset 5 jam yang belum diketahui setelah Shared dengan waktu reset terverifikasi.
3. Gunakan sisa kuota 5 jam di atas 0% sebagai syarat Shared. Persentase dan waktu reset mingguan tidak memengaruhi urutan Shared. Kuota mingguan 0% tetap menggugurkan akun karena akses sudah terkena limit.
4. Jika tidak ada Shared yang layak, gunakan aturan Personal yang ada di panel. Hitung kuota efektif dari nilai terendah antara sisa 5 jam dan mingguan jika keduanya terbaca. Dahulukan kandidat sehat sebelum mempertimbangkan urgensi reset.
5. Pakai aturan kelayakan dan pengurutan yang sama untuk rekomendasi panel dan tujuan Auto-Switch.

| Akun | Jenis | Sisa 5 jam | Reset 5 jam | Sisa mingguan | Hasil |
|---|---|---:|---:|---:|---|
| A | Shared | 12% | 15 menit | 8% | Pilihan pertama |
| B | Shared | 80% | 45 menit | 90% | Pilihan kedua |
| C | Shared | 55% | 10 menit | 0% | Lewati |
| D | Personal | 90% | 20 menit | 85% | Cadangan |

## Kapan Auto-Switch berpindah

- Saat Personal aktif, pilih Shared terbaik ketika sesi terkonfirmasi idle dan Auto-Switch sudah diaktifkan.
- Saat Shared aktif, pertahankan akun sampai kuotanya habis atau akun tidak tersedia. Perubahan urutan antar-Shared saja tidak memicu perpindahan.
- Jika sesi sedang berjalan atau statusnya belum diketahui, siapkan kandidat dan tunda perpindahan sampai sesi terkonfirmasi idle.

Perubahan langsung dari akun dengan sedikit sisa kuota dapat menambah frekuensi perpindahan. Aturan mempertahankan Shared aktif membatasi perpindahan yang hanya disebabkan perubahan ranking.

Dokumen ini adalah usulan strategi. Perilakunya belum diterapkan atau diuji dengan akun live.
