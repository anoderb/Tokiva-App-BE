import { supabaseAdmin } from '../../lib/supabase.js';
import { BadRequest } from '../../utils/errors.js';

const REG_KEY = 'registrasi_terbuka';

function parseBooleanSetting(raw, fallback = true) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (clean === 'false' || clean === '0') return false;
    if (clean === 'true' || clean === '1') return true;
  }
  return fallback;
}

/**
 * Cek apakah pendaftaran toko mandiri (/auth/register) sedang dibuka oleh Superadmin
 */
export async function isRegistrasiTerbuka() {
  const { data, error } = await supabaseAdmin
    .from('pengaturan_platform')
    .select('nilai')
    .eq('kunci', REG_KEY)
    .maybeSingle();

  if (error) throw error;
  if (!data) return true;
  return parseBooleanSetting(data.nilai, true);
}

/**
 * Ambil seluruh pengaturan global platform untuk Superadmin
 */
export async function getAdminPlatformSettings() {
  const { data, error } = await supabaseAdmin
    .from('pengaturan_platform')
    .select('kunci, nilai, diubah_pada, diubah_oleh')
    .eq('kunci', REG_KEY)
    .maybeSingle();

  if (error) throw error;

  return {
    registrasi_terbuka: data ? parseBooleanSetting(data.nilai, true) : true,
    diubah_pada: data?.diubah_pada || null,
    diubah_oleh: data?.diubah_oleh || null,
  };
}

/**
 * Perbarui pengaturan global platform (saat ini: registrasi_terbuka)
 */
export async function updateAdminPlatformSettings(adminUserId, payload = {}) {
  if (typeof payload.registrasi_terbuka !== 'boolean') {
    throw new BadRequest('Nilai registrasi_terbuka wajib berupa boolean (true/false)');
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('pengaturan_platform')
    .upsert(
      {
        kunci: REG_KEY,
        nilai: payload.registrasi_terbuka,
        diubah_oleh: adminUserId || null,
        diubah_pada: nowIso,
      },
      { onConflict: 'kunci' }
    )
    .select('kunci, nilai, diubah_pada, diubah_oleh')
    .single();

  if (error) throw error;

  return {
    registrasi_terbuka: parseBooleanSetting(data?.nilai, true),
    diubah_pada: data?.diubah_pada || nowIso,
    diubah_oleh: data?.diubah_oleh || adminUserId || null,
  };
}
