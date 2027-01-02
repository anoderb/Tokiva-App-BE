import { supabaseAdmin } from '../../lib/supabase.js';
import { NotFound, BadRequest } from '../../utils/errors.js';
import { buildSignedHfProxyPath } from '../../routes/public/media-proxy-guard.js';
import { buildStorageProxyPath } from '../../utils/media-url.js';
import {
  buildHfSamplePath,
  isProtectedStagingPath,
  recountKelasMetrics,
  resolveCanonicalHfFolderForClass,
} from './helpers.js';
import {
  deleteFilesFromHuggingFace,
  moveFilesInHuggingFace,
} from './huggingface.js';
import { uploadBurstSampel } from './sampel-upload.js';

export { uploadBurstSampel };

/**
 * Helper terpusat untuk resolver URL foto sampel via proxy backend (tanpa mengekspos Supabase URL).
 */
function resolveSampelFotoUrl(row) {
  if (!row) return null;
  if (row.foto_url) return row.foto_url;
  if (row.lokasi_simpan === 'huggingface' && row.hf_path) {
    return buildSignedHfProxyPath(row.hf_path);
  }
  if (row.path_supabase) {
    return buildStorageProxyPath('dataset-raw-temp', row.path_supabase);
  }
  return null;
}

/**
 * Helper terpusat untuk filter query ai_sampel agar konsisten antara list dan ringkasan per kelas.
 */
function applySampelFilters(query, { kelas_id, terverifikasi, status, sumber, lokasi_simpan } = {}) {
  let q = query;

  if (kelas_id) q = q.eq('kelas_id', kelas_id);

  if (lokasi_simpan) {
    if (lokasi_simpan === 'huggingface') {
      q = q.eq('lokasi_simpan', 'huggingface');
    } else if (lokasi_simpan === 'supabase' || lokasi_simpan === 'supabase_temp') {
      q = q.neq('lokasi_simpan', 'huggingface');
    } else {
      q = q.eq('lokasi_simpan', lokasi_simpan);
    }
  }

  if (sumber) {
    if (sumber === 'owner' || sumber === 'owner_produk') {
      q = q.or('sumber.eq.owner_produk,sumber.eq.owner_studio,sumber.eq.owner');
    } else if (sumber === 'kasir') {
      q = q.or('sumber.eq.koreksi_kasir,sumber.eq.kasir');
    } else if (sumber === 'admin') {
      q = q.not('sumber', 'in', '("koreksi_kasir","kasir","owner_produk","owner_studio","owner")');
    } else {
      q = q.eq('sumber', sumber);
    }
  }

  if (terverifikasi !== undefined && terverifikasi !== null && terverifikasi !== '') {
    q = q.eq('terverifikasi', terverifikasi === 'true' || terverifikasi === true);
  } else if (status === 'diterima') {
    q = q.eq('terverifikasi', true);
  } else if (status === 'menunggu') {
    q = q.eq('terverifikasi', false);
  }

  return q;
}

function classifySampelSourceBucket(sumber) {
  const s = String(sumber || '').toLowerCase();
  if (s === 'owner_produk' || s === 'owner_studio' || s === 'owner') return 'owner';
  if (s === 'koreksi_kasir' || s === 'kasir') return 'kasir';
  return 'admin';
}

function resolveStatusFilterMode({ terverifikasi, status } = {}) {
  if (terverifikasi === true || terverifikasi === 'true' || status === 'diterima') {
    return 'diterima';
  }
  if (terverifikasi === false || terverifikasi === 'false' || status === 'menunggu') {
    return 'menunggu';
  }
  return 'semua';
}

/**
 * Ringkasan Sampel Foto AI Dikelompokkan Per Kelas / Produk
 */
export async function getRingkasanSampelPerKelas({
  kelas_id,
  terverifikasi,
  status,
  sumber,
  lokasi_simpan,
  search,
} = {}) {
  const PAGE_SIZE = 1000;
  const rows = [];
  const seenIds = new Set();
  let offset = 0;

  while (true) {
    let query = supabaseAdmin
      .from('ai_sampel')
      .select(
        `
        id,
        kelas_id,
        sumber,
        terverifikasi,
        lokasi_simpan,
        hf_path,
        path_supabase,
        dibuat_pada,
        kelas:kelas_id(id, kode_kelas, nama, kategori)
      `
      )
      .order('dibuat_pada', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    // Agregasi penuh per kelas (filter sumber/lokasi/kelas diterapkan, status difilter setelah di-group)
    query = applySampelFilters(query, { kelas_id, sumber, lokasi_simpan });

    const { data, error } = await query;
    if (error) throw error;

    const batch = data || [];
    for (const row of batch) {
      if (!row?.id || seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      rows.push(row);
    }
    if (batch.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  const statusMode = resolveStatusFilterMode({ terverifikasi, status });
  const groupMap = new Map();

  for (const row of rows) {
    const key = row.kelas_id || '__unassigned__';
    let group = groupMap.get(key);
    if (!group) {
      group = {
        kelas_id: row.kelas_id || null,
        kode_kelas: row.kelas?.kode_kelas || null,
        nama: row.kelas?.nama || 'Tanpa Kelas / Produk',
        kategori: row.kelas?.kategori || null,
        total_sampel: 0,
        menunggu_count: 0,
        terverifikasi_count: 0,
        sources_pending: { owner: 0, kasir: 0, admin: 0 },
        sources_verified: { owner: 0, kasir: 0, admin: 0 },
        sumber_set: new Set(),
        latest_dibuat_pada: row.dibuat_pada || null,
        latest_row: row,
        pending_thumb_row: null,
        verified_thumb_row: null,
      };
      groupMap.set(key, group);
    }

    const hasMedia = Boolean(row.hf_path || row.path_supabase);
    const bucket = classifySampelSourceBucket(row.sumber);
    group.total_sampel += 1;

    if (row.terverifikasi) {
      group.terverifikasi_count += 1;
      group.sources_verified[bucket] += 1;
      if (!group.verified_thumb_row && hasMedia) group.verified_thumb_row = row;
    } else {
      group.menunggu_count += 1;
      group.sources_pending[bucket] += 1;
      if (!group.pending_thumb_row && hasMedia) group.pending_thumb_row = row;
    }

    if (row.sumber) group.sumber_set.add(row.sumber);
  }

  const normalizedSearch = String(search || '').trim().toLowerCase();
  let allGroups = Array.from(groupMap.values()).map((entry) => {
    const activeSources =
      statusMode === 'menunggu'
        ? entry.sources_pending
        : statusMode === 'diterima'
          ? entry.sources_verified
          : {
              owner: entry.sources_pending.owner + entry.sources_verified.owner,
              kasir: entry.sources_pending.kasir + entry.sources_verified.kasir,
              admin: entry.sources_pending.admin + entry.sources_verified.admin,
            };

    const preferredThumb =
      statusMode === 'menunggu'
        ? entry.pending_thumb_row || entry.latest_row
        : statusMode === 'diterima'
          ? entry.verified_thumb_row || entry.latest_row
          : entry.pending_thumb_row || entry.verified_thumb_row || entry.latest_row;

    return {
      kelas_id: entry.kelas_id,
      kode_kelas: entry.kode_kelas,
      nama: entry.nama,
      kategori: entry.kategori,
      total_sampel: entry.total_sampel,
      menunggu_count: entry.menunggu_count,
      terverifikasi_count: entry.terverifikasi_count,
      owner_count: activeSources.owner,
      kasir_count: activeSources.kasir,
      admin_count: activeSources.admin,
      sumber_list: Array.from(entry.sumber_set),
      latest_dibuat_pada: entry.latest_dibuat_pada,
      thumbnail_url: resolveSampelFotoUrl(preferredThumb),
    };
  });

  if (normalizedSearch) {
    allGroups = allGroups.filter((item) => {
      const haystack = `${item.nama || ''} ${item.kode_kelas || ''} ${item.kategori || ''}`.toLowerCase();
      return haystack.includes(normalizedSearch);
    });
  }

  const totals = allGroups.reduce(
    (acc, item) => {
      acc.total_sampel += item.total_sampel;
      acc.total_menunggu += item.menunggu_count;
      acc.total_terverifikasi += item.terverifikasi_count;
      return acc;
    },
    { total_sampel: 0, total_menunggu: 0, total_terverifikasi: 0 }
  );

  const items = allGroups.filter((item) => {
    if (statusMode === 'menunggu') return item.menunggu_count > 0;
    if (statusMode === 'diterima') return item.terverifikasi_count > 0;
    return true;
  });

  items.sort((a, b) => {
    const aHasPending = a.menunggu_count > 0 ? 1 : 0;
    const bHasPending = b.menunggu_count > 0 ? 1 : 0;
    if (aHasPending !== bHasPending) return bHasPending - aHasPending;
    const aTime = a.latest_dibuat_pada ? new Date(a.latest_dibuat_pada).getTime() : 0;
    const bTime = b.latest_dibuat_pada ? new Date(b.latest_dibuat_pada).getTime() : 0;
    if (aTime !== bTime) return bTime - aTime;
    return (a.nama || '').localeCompare(b.nama || '', 'id');
  });

  return {
    items,
    summary: {
      total_kelas: items.length,
      total_sampel: totals.total_sampel,
      total_menunggu: totals.total_menunggu,
      total_terverifikasi: totals.total_terverifikasi,
    },
  };
}

/**
 * Daftar Sampel Foto AI (Review & Kurasi Dataset)
 */
export async function listSampel({ kelas_id, terverifikasi, status, sumber, lokasi_simpan, limit = 50, page = 1 }) {
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  let query = supabaseAdmin
    .from('ai_sampel')
    .select(
      `
      *,
      kelas:kelas_id(id, kode_kelas, nama, kategori)
    `,
      { count: 'exact' }
    );

  query = applySampelFilters(query, { kelas_id, terverifikasi, status, sumber, lokasi_simpan });

  const { data, count, error } = await query
    .order('dibuat_pada', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);
  if (error) throw error;

  const items = (data || []).map((row) => ({
    ...row,
    foto_url: resolveSampelFotoUrl(row),
    tersinkron_hf: row.lokasi_simpan === 'huggingface' || Boolean(row.hf_commit),
  }));

  const total = count || 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return {
    items,
    pagination: { total, page: Number(page), limit: Number(limit), total_pages: totalPages },
    meta: { total, page: Number(page), limit: Number(limit), totalPages },
  };
}

/**
 * Verifikasi Sampel Foto Sebelum Disinkronkan ke Hugging Face Hub
 */
export async function verifikasiSampel({ sampel_ids = [], terverifikasi, status }) {
  if (!sampel_ids || sampel_ids.length === 0) {
    throw new BadRequest('Daftar ID sampel tidak boleh kosong');
  }
  if (status === 'ditolak') return deleteSampelBatch({ sampel_ids });

  const verifiedBool = terverifikasi !== undefined ? Boolean(terverifikasi) : true;
  const { data, error } = await supabaseAdmin
    .from('ai_sampel')
    .update({ terverifikasi: verifiedBool })
    .in('id', sampel_ids)
    .select('id, kelas_id, nama_file, terverifikasi');

  if (error) throw error;
  const affectedKelas = new Set((data || []).map((r) => r.kelas_id).filter(Boolean));
  if (affectedKelas.size > 0) {
    await recountKelasMetrics(affectedKelas);
  }
  return { jumlah_diperbarui: (data || []).length, items: data || [] };
}

/**
 * Hapus Batch Sampel Foto AI (Supabase Storage, Hugging Face & DB) lalu Recount Kelas
 */
export async function deleteSampelBatch({ sampel_ids = [] } = {}) {
  if (!sampel_ids || sampel_ids.length === 0) {
    throw new BadRequest('Daftar ID sampel tidak boleh kosong');
  }

  const { data: rows, error: fErr } = await supabaseAdmin
    .from('ai_sampel')
    .select('id, kelas_id, path_supabase, hf_path, lokasi_simpan')
    .in('id', sampel_ids);
  if (fErr) throw fErr;

  const affectedKelas = new Set((rows || []).map((r) => r.kelas_id).filter(Boolean));
  const storagePaths = [
    ...new Set((rows || []).map((r) => r.path_supabase).filter((p) => p && !isProtectedStagingPath(p))),
  ];
  if (storagePaths.length > 0) {
    await Promise.resolve(supabaseAdmin.storage.from('dataset-raw-temp').remove(storagePaths)).catch(() => {});
  }

  const hfPaths = (rows || []).filter((r) => r.lokasi_simpan === 'huggingface' && r.hf_path).map((r) => r.hf_path);
  const hfRes = await deleteFilesFromHuggingFace(hfPaths, 'Tokiva Delete Samples');

  const { error } = await supabaseAdmin.from('ai_sampel').delete().in('id', sampel_ids);
  if (error) throw error;

  await recountKelasMetrics(affectedKelas);
  return { jumlah_dihapus: (rows || []).length, hf_deleted: hfRes?.deleted || 0 };
}

/**
 * Ubah Kelas Produk untuk Sampel Foto Terpilih (Sync pindah file di Hugging Face + Recount Kelas)
 */
export async function ubahKelasSampel({ sampel_ids = [], kelas_id } = {}) {
  if (!sampel_ids || sampel_ids.length === 0 || !kelas_id) {
    throw new BadRequest('sampel_ids dan kelas_id tujuan wajib diisi');
  }

  const { data: targetKelas, error: kErr } = await supabaseAdmin
    .from('ai_kelas')
    .select('id, kode_kelas')
    .eq('id', kelas_id)
    .maybeSingle();
  if (kErr) throw kErr;
  if (!targetKelas) throw new NotFound('Kelas AI tujuan tidak ditemukan');

  const { data: currentRows, error: fErr } = await supabaseAdmin
    .from('ai_sampel')
    .select('id, kelas_id, nama_file, hf_path, lokasi_simpan')
    .in('id', sampel_ids);
  if (fErr) throw fErr;

  const targetFolder = await resolveCanonicalHfFolderForClass(targetKelas.id, targetKelas.kode_kelas);
  const affectedKelas = new Set([kelas_id, ...(currentRows || []).map((r) => r.kelas_id).filter(Boolean)]);
  const hfMoves = (currentRows || [])
    .filter((r) => r.lokasi_simpan === 'huggingface' && r.hf_path && r.kelas_id !== kelas_id)
    .map((r) => ({ id: r.id, oldPath: r.hf_path, newPath: buildHfSamplePath(targetFolder, r.nama_file) }));

  const moveRes = await moveFilesInHuggingFace(hfMoves, `Tokiva Move Samples to ${targetFolder}`);
  const nowIso = new Date().toISOString();
  const movedIdSet = new Set();
  const updatedItems = [];

  for (const moved of moveRes.moved || []) {
    movedIdSet.add(moved.id);
    const { data: upd, error: uErr } = await supabaseAdmin
      .from('ai_sampel')
      .update({ kelas_id, hf_path: moved.newPath, hf_commit: moved.commitOid, tgl_sync: nowIso })
      .eq('id', moved.id)
      .select('id, nama_file, kelas_id')
      .single();
    if (uErr) throw uErr;
    if (upd) updatedItems.push(upd);
  }

  const remainingIds = (currentRows || []).map((r) => r.id).filter((sid) => !movedIdSet.has(sid));
  if (remainingIds.length > 0) {
    const { data: updRest, error: rErr } = await supabaseAdmin
      .from('ai_sampel')
      .update({ kelas_id })
      .in('id', remainingIds)
      .select('id, nama_file, kelas_id');
    if (rErr) throw rErr;
    if (updRest) updatedItems.push(...updRest);
  }

  await recountKelasMetrics(affectedKelas);
  return { jumlah_diperbarui: updatedItems.length, hf_moved: (moveRes.moved || []).length, items: updatedItems };
}
