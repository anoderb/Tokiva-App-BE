import { supabaseAdmin, supabaseAuth } from '../../lib/supabase.js';
import { BadRequest, Conflict, Forbidden, NotFound, Unauthorized } from '../../utils/errors.js';
import { invalidateAuthCache } from '../../plugins/auth.js';
import { createTokoDanOwner } from '../admin/platform.js';
import { isRegistrasiTerbuka } from '../admin/pengaturan.js';
import { sendVerificationEmail } from './verification.js';

function sanitizeUserProfile(profile) {
  if (!profile) return { user: null, toko: null };
  const { toko, pin_kasir: _omitPin, ...userData } = profile;
  return {
    user: userData,
    toko: toko || null,
  };
}

/**
 * Logika Bisnis: Ambil Profil Pengguna & Toko
 */
export async function getProfil(userId) {
  const { data: userProfile, error } = await supabaseAdmin
    .from('pengguna')
    .select('*, toko:toko_id(*)')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (!userProfile) {
    throw new NotFound('Profil pengguna tidak ditemukan');
  }

  return sanitizeUserProfile(userProfile);
}

/**
 * Logika Bisnis: Perbarui Profil Pengguna Aktif
 */
export async function updateProfil(userId, payload) {
  const { nama_lengkap, telepon } = payload || {};
  const updates = {};
  if (nama_lengkap !== undefined) updates.nama_lengkap = String(nama_lengkap).trim();
  if (telepon !== undefined) updates.telepon = telepon ? String(telepon).trim() : null;

  if (Object.keys(updates).length === 0) {
    throw new BadRequest('Tidak ada data profil yang diubah');
  }

  const { data: updated, error } = await supabaseAdmin
    .from('pengguna')
    .update(updates)
    .eq('id', userId)
    .select('*, toko:toko_id(*)')
    .single();

  if (error) throw error;

  invalidateAuthCache(userId);
  return sanitizeUserProfile(updated);
}

/**
 * Helper: Verifikasi kata sandi saat ini untuk aksi sensitif (ubah password / email)
 */
async function verifyCurrentUserPassword(userId, currentPassword) {
  if (!currentPassword || !String(currentPassword).trim()) {
    throw new BadRequest('Kata sandi saat ini wajib diisi untuk verifikasi');
  }

  const { data: userRow, error: uErr } = await supabaseAdmin
    .from('pengguna')
    .select('email, peran')
    .eq('id', userId)
    .maybeSingle();

  if (uErr) throw uErr;
  if (!userRow) throw new NotFound('Akun pengguna tidak ditemukan');

  const { error: verifyErr } = await supabaseAuth.auth.signInWithPassword({
    email: userRow.email,
    password: String(currentPassword),
  });
  if (verifyErr) {
    throw new Unauthorized('Kata sandi saat ini tidak sesuai');
  }

  return userRow;
}

/**
 * Logika Bisnis: Ganti Email Pengguna Aktif (sinkron ke Supabase Auth & tabel pengguna)
 */
export async function updateEmail(userId, { email_baru, password_konfirmasi }) {
  const cleanEmail = String(email_baru || '').trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new BadRequest('Format email baru tidak valid');
  }

  const currentRow = await verifyCurrentUserPassword(userId, password_konfirmasi);
  const oldEmail = String(currentRow.email || '').trim().toLowerCase();
  if (cleanEmail === oldEmail) {
    throw new BadRequest('Email baru tidak boleh sama dengan email saat ini');
  }

  const { data: duplicate } = await supabaseAdmin
    .from('pengguna')
    .select('id')
    .eq('email', cleanEmail)
    .neq('id', userId)
    .maybeSingle();

  if (duplicate) {
    throw new Conflict(`Email '${cleanEmail}' sudah digunakan oleh akun lain`);
  }

  const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(userId, {
    email: cleanEmail,
    email_confirm: true,
  });
  if (authErr) {
    throw new BadRequest(`Gagal mengubah email autentikasi: ${authErr.message}`);
  }

  const { data: updated, error: dbErr } = await supabaseAdmin
    .from('pengguna')
    .update({ email: cleanEmail })
    .eq('id', userId)
    .select('*, toko:toko_id(*)')
    .single();

  if (dbErr) {
    await supabaseAdmin.auth.admin
      .updateUserById(userId, { email: oldEmail, email_confirm: true })
      .catch(() => {});
    throw dbErr;
  }

  invalidateAuthCache(userId);
  return sanitizeUserProfile(updated);
}

/**
 * Logika Bisnis: Ganti Password Pengguna Aktif (wajib verifikasi kata sandi lama untuk semua peran)
 */
export async function updatePassword(userId, { password_lama, password_baru }) {
  if (!password_baru || String(password_baru).length < 6) {
    throw new BadRequest('Password baru minimal 6 karakter');
  }

  await verifyCurrentUserPassword(userId, password_lama);

  const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, {
    password: String(password_baru),
  });

  if (error) {
    throw new BadRequest(`Gagal mengubah password: ${error.message}`);
  }

  invalidateAuthCache(userId);
  return { updated: true };
}

/**
 * Logika Bisnis: Registrasi Mandiri Toko & Akun Owner Baru (dengan verifikasi email Resend)
 */
export async function registerOwner(payload) {
  const registrasiTerbuka = await isRegistrasiTerbuka();
  if (!registrasiTerbuka) {
    throw new Forbidden('Pendaftaran toko baru saat ini sedang ditutup oleh Administrator.');
  }

  const {
    nama_toko,
    telepon,
    alamat,
    kota,
    nama_owner,
    email,
    password,
    pin_kasir,
  } = payload || {};

  const created = await createTokoDanOwner({
    nama_toko,
    telepon,
    alamat,
    kota,
    nama_owner,
    email_owner: email,
    password_owner: password,
    pin_kasir,
    require_email_verification: true,
  });

  try {
    await sendVerificationEmail({
      userId: created.owner.id,
      tokoId: created.toko.id,
      email: created.owner.email,
      nama: created.owner.nama_lengkap,
      namaToko: created.toko.nama,
    });
  } catch (mailErr) {
    // Rollback akun dan toko bila email verifikasi gagal dikirim agar user bisa mencoba lagi tanpa email terblokir
    await supabaseAdmin.auth.admin.deleteUser(created.owner.id).catch(() => {});
    await Promise.resolve(supabaseAdmin.from('toko').delete().eq('id', created.toko.id)).catch(() => {});
    throw mailErr;
  }

  return {
    requires_verification: true,
    email: created.owner.email,
    toko: created.toko,
    owner: created.owner,
  };
}
