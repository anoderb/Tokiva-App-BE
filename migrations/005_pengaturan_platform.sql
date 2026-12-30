-- Migrasi 005: Pengaturan Global Platform Tokiva (termasuk Enable/Disable Registrasi Mandiri)
CREATE TABLE IF NOT EXISTS public.pengaturan_platform (
  kunci TEXT PRIMARY KEY,
  nilai JSONB NOT NULL,
  diubah_oleh UUID REFERENCES public.pengguna(id) ON DELETE SET NULL,
  diubah_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.pengaturan_platform ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pengaturan_platform_deny_direct_client ON public.pengaturan_platform;
CREATE POLICY pengaturan_platform_deny_direct_client
  ON public.pengaturan_platform
  FOR ALL
  USING (FALSE)
  WITH CHECK (FALSE);

INSERT INTO public.pengaturan_platform (kunci, nilai)
VALUES ('registrasi_terbuka', 'true'::jsonb)
ON CONFLICT (kunci) DO NOTHING;
