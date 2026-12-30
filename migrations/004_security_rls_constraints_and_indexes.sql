-- Migrasi 004: Pengamanan RLS Tertutup, Unique/Check Constraint, dan Index Performa
-- Aman & idempoten (boleh dijalankan ulang di Supabase SQL Editor tanpa error).
-- Prasyarat arsitektur: seluruh query data aplikasi melewati server backend (service_role),
-- sedangkan akses langsung via Supabase anon/client diblokir oleh RLS.

-- ============================================================================
-- 1. AKTIFKAN ROW LEVEL SECURITY (RLS) TERTUTUP PADA SELURUH TABEL INTI
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'toko',
    'pengguna',
    'kategori',
    'produk_master',
    'produk',
    'produk_satuan',
    'pemasok',
    'mutasi_stok',
    'shift_kasir',
    'transaksi',
    'transaksi_detail',
    'pelanggan',
    'piutang',
    'piutang_bayar',
    'kulakan',
    'kulakan_detail',
    'arus_kas',
    'ai_kelas',
    'ai_sampel',
    'ai_model',
    'ai_log_inferensi'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_deny_direct_client', tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL USING (FALSE) WITH CHECK (FALSE);',
        tbl || '_deny_direct_client',
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 2. UNIQUE PARTIAL INDEXES (CEGAH DUPLIKAT & RACE CONDITION)
-- ============================================================================

-- Cegah 1 toko memiliki 2 produk aktif dengan barcode yang sama
CREATE UNIQUE INDEX IF NOT EXISTS uq_produk_toko_barcode_aktif
  ON public.produk (toko_id, barcode)
  WHERE aktif = TRUE AND barcode IS NOT NULL AND btrim(barcode) <> '';

-- Cegah 1 kasir membuka lebih dari 1 shift berstatus 'terbuka' bersamaan
CREATE UNIQUE INDEX IF NOT EXISTS uq_shift_kasir_terbuka
  ON public.shift_kasir (toko_id, kasir_id)
  WHERE status = 'terbuka';

-- ============================================================================
-- 3. CHECK CONSTRAINTS NILAI NON-NEGATIF
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_produk_harga_stok_non_negatif'
  ) THEN
    ALTER TABLE public.produk
      ADD CONSTRAINT chk_produk_harga_stok_non_negatif
      CHECK (harga_jual >= 0 AND harga_modal >= 0 AND stok >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_transaksi_nominal_non_negatif'
  ) THEN
    ALTER TABLE public.transaksi
      ADD CONSTRAINT chk_transaksi_nominal_non_negatif
      CHECK (subtotal >= 0 AND total >= 0 AND COALESCE(diskon, 0) >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_piutang_nominal_non_negatif'
  ) THEN
    ALTER TABLE public.piutang
      ADD CONSTRAINT chk_piutang_nominal_non_negatif
      CHECK (total_bon >= 0 AND COALESCE(terbayar, 0) >= 0 AND sisa_bon >= 0);
  END IF;
END $$;

-- ============================================================================
-- 4. COMPOSITE INDEXES UNTUK PERFORMA DASHBOARD, STOK & LAPORAN
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_transaksi_toko_tgl_status
  ON public.transaksi (toko_id, tgl_transaksi DESC, status);

CREATE INDEX IF NOT EXISTS idx_mutasi_stok_toko_produk_waktu
  ON public.mutasi_stok (toko_id, produk_id, waktu DESC);

CREATE INDEX IF NOT EXISTS idx_arus_kas_toko_tgl_tipe
  ON public.arus_kas (toko_id, tgl_kas DESC, tipe);

CREATE INDEX IF NOT EXISTS idx_piutang_toko_pelanggan_status
  ON public.piutang (toko_id, pelanggan_id, status);
