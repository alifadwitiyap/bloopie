# Strategi pemilihan akun Orca Boop v1.4

Panel, indikator status, dan Auto-Switch memakai urutan yang sama untuk setiap penyedia. Pemilihan menggunakan kuota model yang dikonfigurasi atau kelompok kuota yang diminta. Kuota efektif adalah sisa terendah antara jendela 5 jam dan mingguan jika keduanya terbaca.

## Syarat kandidat

Lewati akun yang gagal dibaca, kuotanya tidak terbaca, berstatus `needs_check`, sudah mencapai limit, atau belum memulai jendela pemakaian. Sisa 0% pada salah satu jendela juga menggugurkan akun. Jika waktu reset 5 jam atau mingguan yang valid sudah tiba atau lewat, perbarui pembacaan sebelum memakai akun tersebut.

## Urutan prioritas

Tempatkan kandidat pada kelompok pertama yang cocok. Jika semua pembanding dalam kelompok sama, gunakan `accountKey` agar hasil konsisten.

| Prioritas | Syarat | Urutan dalam kelompok |
|---|---|---|
| 1. Kuota besar segera reset | Sisa 5 jam ≥25% dengan reset dalam 30 menit, atau sisa mingguan ≥30% dengan reset dalam 6 jam | Shared dahulu, lalu waktu reset terdekat yang memenuhi syarat, kemudian kuota efektif terbesar |
| 2. Shared sehat | Sisa 5 jam ≥ `sharedMinRemainingPercent` (default 15%) | Reset 5 jam terdekat, lalu sisa 5 jam terbesar. Perbedaan sisa mingguan yang positif tidak memengaruhi urutan |
| 3. Personal sehat | Kuota efektif ≥20% | Ikuti urutan tingkat prioritas Personal yang sudah ada |
| 4. Cadangan | Kandidat tersisa yang masih memiliki kuota positif | Shared dahulu, lalu kuota efektif terbesar, kemudian reset 5 jam terdekat |

Contoh berikut mengasumsikan semua pembacaan masih berlaku dan reset mingguan lebih dari 6 jam lagi.

| Akun | Jenis | Sisa 5 jam | Reset 5 jam | Sisa mingguan | Hasil |
|---|---|---:|---:|---:|---|
| D | Personal | 90% | 20 menit | 85% | Pertama, kuota besar segera reset |
| B | Shared | 80% | 45 menit | 90% | Kedua, Shared sehat |
| A | Shared | 12% | 15 menit | 8% | Cadangan, sisa 5 jam di bawah 15% |
| C | Shared | 55% | 10 menit | 0% | Gugur karena kuota mingguan habis |

## Kapan Auto-Switch berpindah

Jika Auto-Switch aktif dan ada kandidat pengganti, periksa status sesi serta kesegaran data akun aktif terlebih dahulu. Tunda perpindahan jika status sesi belum diketahui atau pembacaan akun aktif menunggu pembaruan setelah reset.

- **Perpindahan wajib** berlaku saat pemakaian mencapai atau melampaui ambang yang dikonfigurasi, akun aktif hilang, atau akun aktif tidak lagi layak. Perpindahan ini dapat berlangsung saat sesi sedang digunakan.
- **Perpindahan proaktif** hanya berlangsung saat sesi dipastikan menganggur dan kandidat berada di kelompok yang lebih tinggi. Pertahankan Shared yang masih sehat. Perubahan urutan dalam kelompok yang sama tidak memicu perpindahan.

## Auto-Boop

Auto-Boop aktif secara default sepanjang hari (00:00–23:59). Jika sisa mingguan kurang dari 20% dan reset masih lebih dari 3 hari lagi, tunda boop. Nilai `weeklyPaceGuardThresholdPercent` 0 menonaktifkan aturan ini. Pemeriksaan kuota minimum mingguan tetap berlaku.

Akun `needs_check` dengan kuota terbaca mendapat satu kesempatan ulang setelah dua kali masa tunggu sejak boop terakhir. Jika jendela tetap belum berjalan setelah satu masa tunggu berikutnya, akun kembali ke `needs_check` sampai ada aktivitas nyata.

Atur `staggeredBoopMinutes` untuk memberi jeda antarboop akun Personal berbeda pada penyedia yang sama. Nilai default 0 menonaktifkan jeda. Akun Shared tidak ikut dalam perhitungan jeda.
