-- Migrasi 006: Pengaturan Wajib Buka Shift Sebelum Transaksi Khusus Owner
-- Catatan: Kasir tetap selalu wajib membuka shift; Owner wajib secara default dan dapat menonaktifkannya di Pengaturan Toko.
ALTER TABLE public.toko
  ADD COLUMN IF NOT EXISTS wajib_shift_owner BOOLEAN NOT NULL DEFAULT TRUE;
