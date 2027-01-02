import { supabaseAdmin } from '../../lib/supabase.js';
import { BadRequest } from '../../utils/errors.js';
import { buildStorageProxyPath } from '../../utils/media-url.js';
import {
  jadikanDataLatihDariLog,
  jadikanDataLatihDariLogBatch,
  koreksiLogInferensi,
  deleteLogInferensiBatch,
} from './inferensi-promote.js';

export {
  jadikanDataLatihDariLog,
  jadikanDataLatihDariLogBatch,
  koreksiLogInferensi,
  deleteLogInferensiBatch,
};

/**
 * Catat Log Inferensi Kamera POS Kasir (Active Learning Umpan Balik)
 */
export async function catatLogInferensi(tokoId, kasirId, payload) {
  const {
    versi_model = 'v1.2.20260912',
    prediksi_kelas_id,
    skor_yakin,
    diterima_kasir = true,
    produk_id_asli = null,
    butuh_koreksi = false,
    foto_cuplikan = null,
    metode_deteksi = 'softmax',
  } = payload;

  if (!tokoId) throw new BadRequest('Konteks toko wajib dimiliki untuk mencatat log inferensi');
  if (!prediksi_kelas_id) throw new BadRequest('ID kelas prediksi AI wajib diisi');

  const safeMetodeDeteksi = String(metode_deteksi || '').toLowerCase() === 'embedding' ? 'embedding' : 'softmax';

  let normalizedSkor = Number(skor_yakin) || 0;
  if (normalizedSkor > 1) normalizedSkor /= 100;
  normalizedSkor = Math.min(0.9999, Math.max(0.0001, Number(normalizedSkor.toFixed(4))));

  let savedFotoPath = null;
  if (foto_cuplikan && typeof foto_cuplikan === 'string') {
    if (foto_cuplikan.startsWith('http') || foto_cuplikan.startsWith('inferensi-log/')) {
      savedFotoPath = foto_cuplikan;
    } else if (foto_cuplikan.startsWith('data:image') || foto_cuplikan.length > 100) {
      try {
        let base64Data = foto_cuplikan;
        let mimeType = 'image/jpeg';
        if (foto_cuplikan.startsWith('data:')) {
          const match = foto_cuplikan.match(/^data:(image\/\w+);base64,(.+)$/);
          if (match) {
            mimeType = match[1];
            base64Data = match[2];
          }
        }
        const buffer = Buffer.from(base64Data, 'base64');
        const ext = mimeType.includes('png') ? 'png' : 'jpg';
        const storagePath = `inferensi-log/pos_infer_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${ext}`;
        const { error: upErr } = await supabaseAdmin.storage
          .from('dataset-raw-temp')
          .upload(storagePath, buffer, { contentType: mimeType, upsert: true });

        if (!upErr) savedFotoPath = storagePath;
        else console.error('Gagal upload cuplikan inferensi ke dataset-raw-temp:', upErr.message);
      } catch (uploadError) {
        console.error('Error proses cuplikan inferensi base64:', uploadError.message);
      }
    }
  }

  const { data, error } = await supabaseAdmin
    .from('ai_log_inferensi')
    .insert({
      toko_id: tokoId,
      kasir_id: kasirId || null,
      versi_model,
      prediksi_kelas_id,
      skor_yakin: normalizedSkor,
      diterima_kasir: Boolean(diterima_kasir),
      produk_id_asli: produk_id_asli || null,
      butuh_koreksi: Boolean(butuh_koreksi || !diterima_kasir),
      foto_cuplikan: savedFotoPath,
      metode_deteksi: safeMetodeDeteksi,
      waktu: new Date().toISOString(),
    })
    .select('*, kelas:prediksi_kelas_id(id, kode_kelas, nama)')
    .single();

  if (error) throw error;
  return data;
}

function resolveInferensiFotoUrl(rawPath) {
  if (!rawPath) return null;
  if (rawPath.startsWith('http') || rawPath.startsWith('data:') || rawPath.startsWith('/api/media/')) {
    return rawPath;
  }
  return buildStorageProxyPath('dataset-raw-temp', rawPath) || rawPath;
}

async function buildProdukAsliKelasMap(rows) {
  const masterIds = [...new Set((rows || []).map((r) => r.produk_asli?.master_id).filter(Boolean))];
  const barcodes = [...new Set((rows || []).map((r) => r.produk_asli?.barcode).filter(Boolean))];
  const byMaster = new Map();
  const byBarcode = new Map();

  if (masterIds.length > 0 || barcodes.length > 0) {
    const [byMasterRes, byBarcodeRes] = await Promise.all([
      masterIds.length > 0
        ? supabaseAdmin.from('ai_kelas').select('id, kode_kelas, nama, kategori, master_id').in('master_id', masterIds)
        : { data: [] },
      barcodes.length > 0
        ? supabaseAdmin.from('ai_kelas').select('id, kode_kelas, nama, kategori, barcode').in('barcode', barcodes)
        : { data: [] },
    ]);
    for (const k of byMasterRes.data || []) {
      if (k.master_id && !byMaster.has(k.master_id)) byMaster.set(k.master_id, k);
    }
    for (const k of byBarcodeRes.data || []) {
      if (k.barcode && !byBarcode.has(k.barcode)) byBarcode.set(k.barcode, k);
    }
  }

  return (produkAsli) => {
    if (!produkAsli) return null;
    return (
      (produkAsli.master_id && byMaster.get(produkAsli.master_id)) ||
      (produkAsli.barcode && byBarcode.get(produkAsli.barcode)) ||
      null
    );
  };
}

async function fetchPromotedLogPaths(rows) {
  const rawPaths = [
    ...new Set(
      (rows || [])
        .map((r) => r.foto_cuplikan)
        .filter((p) => typeof p === 'string' && p.length > 0 && !p.startsWith('data:'))
    ),
  ];
  const promoted = new Map();
  const CHUNK_SIZE = 300;
  for (let i = 0; i < rawPaths.length; i += CHUNK_SIZE) {
    const chunk = rawPaths.slice(i, i + CHUNK_SIZE);
    const { data: existingSamples } = await supabaseAdmin
      .from('ai_sampel')
      .select('path_supabase, terverifikasi')
      .in('path_supabase', chunk);
    for (const s of existingSamples || []) {
      if (!s.path_supabase) continue;
      const prev = promoted.get(s.path_supabase);
      promoted.set(s.path_supabase, {
        terverifikasi: Boolean(prev?.terverifikasi || s.terverifikasi),
      });
    }
  }
  return promoted;
}

async function resolveMatchedProdukIdsForKelas(kelasId) {
  if (!kelasId) return [];
  const { data: kelasRow } = await supabaseAdmin
    .from('ai_kelas')
    .select('id, master_id, barcode')
    .eq('id', kelasId)
    .maybeSingle();

  if (!kelasRow?.master_id && !kelasRow?.barcode) return [];

  const orConds = [];
  if (kelasRow.master_id) orConds.push(`master_id.eq.${kelasRow.master_id}`);
  if (kelasRow.barcode) orConds.push(`barcode.eq.${kelasRow.barcode}`);

  const { data: prodRows } = await supabaseAdmin
    .from('produk_toko')
    .select('id')
    .or(orConds.join(','))
    .limit(200);

  return (prodRows || []).map((p) => p.id).filter(Boolean);
}

function applyLogInferensiFilters(
  query,
  tokoId,
  { butuh_koreksi, versi_model, kelas_id, matchedProdukIds = [] } = {}
) {
  let q = query;
  if (tokoId) q = q.eq('toko_id', tokoId);
  if (butuh_koreksi !== undefined && butuh_koreksi !== null && butuh_koreksi !== '') {
    q = q.eq('butuh_koreksi', butuh_koreksi === 'true' || butuh_koreksi === true);
  }
  if (versi_model) q = q.eq('versi_model', versi_model);

  if (kelas_id) {
    if (matchedProdukIds.length > 0) {
      q = q.or(`prediksi_kelas_id.eq.${kelas_id},produk_id_asli.in.(${matchedProdukIds.join(',')})`);
    } else {
      q = q.eq('prediksi_kelas_id', kelas_id);
    }
  }

  return q;
}

/**
 * Daftar Riwayat Log Inferensi Visual di Kasir
 */
export async function listLogInferensi(
  tokoId,
  { butuh_koreksi, versi_model, kelas_id, limit = 50, page = 1 } = {}
) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const from = (safePage - 1) * safeLimit;
  const to = from + safeLimit - 1;
  const matchedProdukIds = await resolveMatchedProdukIdsForKelas(kelas_id);

  let query = supabaseAdmin
    .from('ai_log_inferensi')
    .select(
      `
      *,
      kelas:prediksi_kelas_id(id, kode_kelas, nama, kategori),
      produk_asli:produk_id_asli(id, nama, barcode, master_id),
      kasir:kasir_id(id, nama_lengkap)
    `,
      { count: 'exact' }
    );

  query = applyLogInferensiFilters(query, tokoId, {
    butuh_koreksi,
    versi_model,
    kelas_id,
    matchedProdukIds,
  });

  const { data, count, error } = await query
    .order('waktu', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);
  if (error) throw error;

  const [resolveProdukKelas, promotedPaths] = await Promise.all([
    buildProdukAsliKelasMap(data || []),
    fetchPromotedLogPaths(data || []),
  ]);

  const items = (data || []).map((row) => {
    const rawPath = row.foto_cuplikan || null;
    const mappedKelas = resolveProdukKelas(row.produk_asli);
    const sampleStatus = rawPath ? promotedPaths.get(rawPath) : null;
    const produkAsli = row.produk_asli
      ? {
          ...row.produk_asli,
          ai_kelas_id: mappedKelas?.id || null,
        }
      : null;
    return {
      ...row,
      produk_asli: produkAsli,
      foto_cuplikan: resolveInferensiFotoUrl(rawPath),
      raw_foto_path: rawPath,
      sudah_jadi_sampel: Boolean(sampleStatus),
      sampel_terverifikasi: Boolean(sampleStatus?.terverifikasi),
      kelas_prediksi: row.kelas,
      dibuat_pada: row.waktu,
    };
  });

  const total = count || 0;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  return {
    items,
    pagination: { total, page: safePage, limit: safeLimit, total_pages: totalPages },
    meta: { total, page: safePage, limit: safeLimit, totalPages },
  };
}

/**
 * Ringkasan Audit Log Inferensi Dikelompokkan Per Produk / Kelas AI
 */
export async function getRingkasanLogInferensiPerProduk(
  tokoId,
  { butuh_koreksi, versi_model, kelas_id, search } = {}
) {
  const PAGE_SIZE = 1000;
  const rows = [];
  const seenIds = new Set();
  const matchedProdukIds = await resolveMatchedProdukIdsForKelas(kelas_id);
  let offset = 0;

  while (true) {
    let query = supabaseAdmin
      .from('ai_log_inferensi')
      .select(
        `
        id,
        waktu,
        versi_model,
        prediksi_kelas_id,
        produk_id_asli,
        skor_yakin,
        diterima_kasir,
        butuh_koreksi,
        foto_cuplikan,
        kelas:prediksi_kelas_id(id, kode_kelas, nama, kategori),
        produk_asli:produk_id_asli(id, nama, barcode, master_id)
      `
      )
      .order('waktu', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    query = applyLogInferensiFilters(query, tokoId, {
      butuh_koreksi,
      versi_model,
      kelas_id,
      matchedProdukIds,
    });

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

  const [resolveProdukKelas, promotedPaths] = await Promise.all([
    buildProdukAsliKelasMap(rows),
    fetchPromotedLogPaths(rows),
  ]);

  const groupMap = new Map();
  const modelVersionSet = new Set();

  for (const row of rows) {
    if (row.versi_model) modelVersionSet.add(row.versi_model);

    const mappedAsliKelas = resolveProdukKelas(row.produk_asli);
    const effectiveKelas =
      row.butuh_koreksi && mappedAsliKelas
        ? mappedAsliKelas
        : row.kelas || mappedAsliKelas || null;

    const groupKey = effectiveKelas?.id || (row.produk_asli?.nama ? `produk:${row.produk_asli.nama}` : '__unassigned__');
    const groupNama =
      effectiveKelas?.nama ||
      (row.butuh_koreksi ? row.produk_asli?.nama : null) ||
      row.produk_asli?.nama ||
      'Produk Tidak Teridentifikasi';

    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        kelas_id: effectiveKelas?.id || null,
        kode_kelas: effectiveKelas?.kode_kelas || null,
        nama: groupNama,
        kategori: effectiveKelas?.kategori || null,
        total_log: 0,
        diterima_count: 0,
        koreksi_count: 0,
        siap_data_latih_count: 0,
        sudah_dataset_count: 0,
        skor_sum: 0,
        skor_count: 0,
        latest_waktu: row.waktu || null,
        thumbnail_url: null,
      };
      groupMap.set(groupKey, group);
    }

    group.total_log += 1;
    if (row.butuh_koreksi) group.koreksi_count += 1;
    else group.diterima_count += 1;

    if (typeof row.skor_yakin === 'number' && Number.isFinite(row.skor_yakin)) {
      group.skor_sum += row.skor_yakin <= 1 ? row.skor_yakin * 100 : row.skor_yakin;
      group.skor_count += 1;
    }

    const rawPath = row.foto_cuplikan || null;
    if (rawPath) {
      if (!group.thumbnail_url) {
        group.thumbnail_url = resolveInferensiFotoUrl(rawPath);
      }
      if (!String(rawPath).startsWith('data:') && promotedPaths.has(rawPath)) {
        group.sudah_dataset_count += 1;
      } else {
        group.siap_data_latih_count += 1;
      }
    }
  }

  const normalizedSearch = String(search || '').trim().toLowerCase();
  let items = Array.from(groupMap.values()).map((entry) => ({
    kelas_id: entry.kelas_id,
    kode_kelas: entry.kode_kelas,
    nama: entry.nama,
    kategori: entry.kategori,
    total_log: entry.total_log,
    diterima_count: entry.diterima_count,
    koreksi_count: entry.koreksi_count,
    siap_data_latih_count: entry.siap_data_latih_count,
    sudah_dataset_count: entry.sudah_dataset_count,
    avg_skor_yakin: entry.skor_count > 0 ? Number((entry.skor_sum / entry.skor_count).toFixed(1)) : 0,
    latest_waktu: entry.latest_waktu,
    thumbnail_url: entry.thumbnail_url,
  }));

  if (normalizedSearch) {
    items = items.filter((item) => {
      const hay = `${item.nama || ''} ${item.kode_kelas || ''} ${item.kategori || ''}`.toLowerCase();
      return hay.includes(normalizedSearch);
    });
  }

  items.sort((a, b) => {
    if (a.koreksi_count > 0 !== b.koreksi_count > 0) return b.koreksi_count > 0 ? 1 : -1;
    const aTime = a.latest_waktu ? new Date(a.latest_waktu).getTime() : 0;
    const bTime = b.latest_waktu ? new Date(b.latest_waktu).getTime() : 0;
    if (aTime !== bTime) return bTime - aTime;
    return (a.nama || '').localeCompare(b.nama || '', 'id');
  });

  const summary = items.reduce(
    (acc, it) => {
      acc.total_log += it.total_log;
      acc.total_diterima += it.diterima_count;
      acc.total_koreksi += it.koreksi_count;
      acc.total_siap_latih += it.siap_data_latih_count;
      return acc;
    },
    { total_produk: items.length, total_log: 0, total_diterima: 0, total_koreksi: 0, total_siap_latih: 0 }
  );

  return {
    items,
    summary,
    versi_models: Array.from(modelVersionSet).sort(),
  };
}

/**
 * Ringkasan Akurasi Deteksi Lapangan (Real-World POS Accuracy)
 */
export async function getRingkasanAkurasi(tokoId, { versi_model } = {}) {
  const buildBaseQuery = () => {
    let q = supabaseAdmin.from('ai_log_inferensi').select('id', { count: 'exact', head: true });
    if (tokoId) q = q.eq('toko_id', tokoId);
    if (versi_model) q = q.eq('versi_model', versi_model);
    return q;
  };

  const [{ count: totalCount, error: totalErr }, { count: diterimaCount, error: ditErr }] = await Promise.all([
    buildBaseQuery(),
    buildBaseQuery().eq('butuh_koreksi', false),
  ]);

  if (totalErr) throw totalErr;
  if (ditErr) throw ditErr;

  const total = Number(totalCount || 0);
  const diterima = Number(diterimaCount || 0);
  return {
    versi_model: versi_model || 'semua',
    total_deteksi: total,
    diterima_kasir: diterima,
    butuh_koreksi: Math.max(0, total - diterima),
    akurasi_lapangan_persen: total > 0 ? Number(((diterima / total) * 100).toFixed(2)) : null,
  };
}
