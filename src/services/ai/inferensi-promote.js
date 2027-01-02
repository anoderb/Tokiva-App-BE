import { supabaseAdmin } from '../../lib/supabase.js';
import { BadRequest, NotFound } from '../../utils/errors.js';
import { isProtectedStagingPath, recountKelasMetrics } from './helpers.js';

async function resolveAiKelasIdForProduk(produkRow) {
  if (!produkRow) return null;
  if (produkRow.master_id) {
    const { data: byMaster } = await supabaseAdmin
      .from('ai_kelas')
      .select('id')
      .eq('master_id', produkRow.master_id)
      .limit(1)
      .maybeSingle();
    if (byMaster?.id) return byMaster.id;
  }
  if (produkRow.barcode) {
    const { data: byBarcode } = await supabaseAdmin
      .from('ai_kelas')
      .select('id')
      .eq('barcode', produkRow.barcode)
      .limit(1)
      .maybeSingle();
    if (byBarcode?.id) return byBarcode.id;
  }
  return null;
}

async function resolveTargetKelasForLog(logRow, overrideKelasId = null) {
  if (overrideKelasId) {
    const { data: kCheck } = await supabaseAdmin
      .from('ai_kelas')
      .select('id')
      .eq('id', overrideKelasId)
      .maybeSingle();
    if (kCheck?.id) return kCheck.id;

    const { data: pCheck } = await supabaseAdmin
      .from('produk_toko')
      .select('id, master_id, barcode')
      .eq('id', overrideKelasId)
      .maybeSingle();
    const mapped = await resolveAiKelasIdForProduk(pCheck);
    if (mapped) return mapped;
  }

  return (
    (await resolveAiKelasIdForProduk(logRow?.produk_asli)) ||
    logRow?.prediksi_kelas_id ||
    null
  );
}

/**
 * Konversi Log Inferensi Kasir menjadi Sampel Latih AI (Langsung Terverifikasi oleh Admin)
 */
export async function jadikanDataLatihDariLog(
  logId,
  { kelas_id = null, terverifikasi = false } = {}
) {
  const { data: logRow, error: lErr } = await supabaseAdmin
    .from('ai_log_inferensi')
    .select('*, kelas:prediksi_kelas_id(id, kode_kelas, nama), produk_asli:produk_id_asli(id, master_id, barcode)')
    .eq('id', logId)
    .maybeSingle();

  if (lErr || !logRow) {
    throw new BadRequest('Log inferensi tidak ditemukan');
  }

  const targetKelasId = await resolveTargetKelasForLog(logRow, kelas_id);
  if (!targetKelasId) {
    throw new BadRequest('Kelas AI tujuan tidak ditemukan atau belum dipetakan pada produk terkait');
  }

  if (logRow.foto_cuplikan) {
    const { data: dupRow } = await supabaseAdmin
      .from('ai_sampel')
      .select('id')
      .eq('path_supabase', logRow.foto_cuplikan)
      .limit(1)
      .maybeSingle();

    if (dupRow?.id) {
      throw new BadRequest('Foto cuplikan log inferensi ini sudah masuk ke dataset sebelumnya');
    }
  }

  const fileName = `pos_log_${String(logId).slice(0, 8)}_${Date.now()}.jpg`;
  const { data: inserted, error: insErr } = await supabaseAdmin
    .from('ai_sampel')
    .insert({
      kelas_id: targetKelasId,
      nama_file: fileName,
      sudut: 'Umum',
      sumber: 'koreksi_kasir',
      resolusi: '224x224',
      ukuran_byte: 45000,
      lokasi_simpan: 'supabase',
      path_supabase: logRow.foto_cuplikan || null,
      split: 'train',
      terverifikasi: Boolean(terverifikasi),
    })
    .select()
    .single();

  if (insErr) throw insErr;

  await recountKelasMetrics(targetKelasId);
  return inserted;
}

/**
 * Konversi Batch Log Inferensi Menjadi Sampel Dataset Terverifikasi
 */
export async function jadikanDataLatihDariLogBatch({
  log_ids = [],
  kelas_id = null,
  terverifikasi = false,
} = {}) {
  const uniqueIds = [...new Set((log_ids || []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new BadRequest('Daftar ID log tidak boleh kosong');
  }

  const { data: logRows, error: lErr } = await supabaseAdmin
    .from('ai_log_inferensi')
    .select('id, prediksi_kelas_id, produk_id_asli, foto_cuplikan, produk_asli:produk_id_asli(id, master_id, barcode)')
    .in('id', uniqueIds);
  if (lErr) throw lErr;

  const fotoPaths = [
    ...new Set((logRows || []).map((r) => r.foto_cuplikan).filter((p) => typeof p === 'string' && p.length > 0)),
  ];
  const existingPathSet = new Set();
  if (fotoPaths.length > 0) {
    const { data: dupRows } = await supabaseAdmin
      .from('ai_sampel')
      .select('path_supabase')
      .in('path_supabase', fotoPaths);
    for (const d of dupRows || []) {
      if (d.path_supabase) existingPathSet.add(d.path_supabase);
    }
  }

  let overrideKelasResolved = null;
  if (kelas_id) {
    const { data: kCheck } = await supabaseAdmin.from('ai_kelas').select('id').eq('id', kelas_id).maybeSingle();
    if (kCheck?.id) overrideKelasResolved = kCheck.id;
  }

  const insertPayloads = [];
  let skippedDuplicate = 0;
  let skippedNoPhoto = 0;
  let skippedNoClass = 0;
  const affectedKelas = new Set();
  const stamp = Date.now();

  for (let i = 0; i < (logRows || []).length; i += 1) {
    const row = logRows[i];
    if (!row.foto_cuplikan) {
      skippedNoPhoto += 1;
      continue;
    }
    if (existingPathSet.has(row.foto_cuplikan)) {
      skippedDuplicate += 1;
      continue;
    }
    const targetKelasId = overrideKelasResolved || (await resolveTargetKelasForLog(row, null));
    if (!targetKelasId) {
      skippedNoClass += 1;
      continue;
    }

    existingPathSet.add(row.foto_cuplikan);
    affectedKelas.add(targetKelasId);
    insertPayloads.push({
      kelas_id: targetKelasId,
      nama_file: `pos_log_${String(row.id).slice(0, 8)}_${stamp}_${i}.jpg`,
      sudut: 'Umum',
      sumber: 'koreksi_kasir',
      resolusi: '224x224',
      ukuran_byte: 45000,
      lokasi_simpan: 'supabase',
      path_supabase: row.foto_cuplikan,
      split: 'train',
      terverifikasi: Boolean(terverifikasi),
    });
  }

  let inserted = [];
  if (insertPayloads.length > 0) {
    const { data, error: insErr } = await supabaseAdmin
      .from('ai_sampel')
      .insert(insertPayloads)
      .select();
    if (insErr) throw insErr;
    inserted = data || [];
    await recountKelasMetrics(affectedKelas);
  }

  return {
    jumlah_berhasil: inserted.length,
    jumlah_dilewati_duplikat: skippedDuplicate,
    jumlah_tanpa_foto: skippedNoPhoto,
    jumlah_tanpa_kelas: skippedNoClass,
    items: inserted,
  };
}

/**
 * Koreksi Status & Produk Asli pada Log Inferensi yang Salah Deteksi
 */
export async function koreksiLogInferensi(
  logId,
  { kelas_id = null, butuh_koreksi = true } = {}
) {
  const { data: logRow, error: lErr } = await supabaseAdmin
    .from('ai_log_inferensi')
    .select('id, toko_id, prediksi_kelas_id, produk_id_asli')
    .eq('id', logId)
    .maybeSingle();

  if (lErr) throw lErr;
  if (!logRow) throw new NotFound('Log inferensi tidak ditemukan');

  let nextProdukAsliId = logRow.produk_id_asli;
  let correctedKelasNama = null;

  if (kelas_id) {
    const { data: kelasRow, error: kErr } = await supabaseAdmin
      .from('ai_kelas')
      .select('id, nama, master_id, barcode')
      .eq('id', kelas_id)
      .maybeSingle();
    if (kErr) throw kErr;
    if (!kelasRow) throw new BadRequest('Kelas AI tujuan tidak ditemukan');
    correctedKelasNama = kelasRow.nama;

    if (kelasRow.master_id || kelasRow.barcode) {
      const orConds = [];
      if (kelasRow.master_id) orConds.push(`master_id.eq.${kelasRow.master_id}`);
      if (kelasRow.barcode) orConds.push(`barcode.eq.${kelasRow.barcode}`);

      let prodQuery = supabaseAdmin
        .from('produk_toko')
        .select('id, toko_id')
        .or(orConds.join(','))
        .limit(20);
      const { data: prodRows } = await prodQuery;
      const preferred =
        (prodRows || []).find((p) => p.toko_id === logRow.toko_id) ||
        (prodRows || [])[0] ||
        null;
      if (preferred?.id) {
        nextProdukAsliId = preferred.id;
      }
    }
  }

  const isCorrection = Boolean(butuh_koreksi);
  const { data: updated, error: uErr } = await supabaseAdmin
    .from('ai_log_inferensi')
    .update({
      butuh_koreksi: isCorrection,
      diterima_kasir: !isCorrection,
      produk_id_asli: nextProdukAsliId,
    })
    .eq('id', logId)
    .select('*, kelas:prediksi_kelas_id(id, kode_kelas, nama), produk_asli:produk_id_asli(id, nama, barcode, master_id)')
    .single();

  if (uErr) throw uErr;
  return { ...updated, corrected_kelas_nama: correctedKelasNama };
}

/**
 * Hapus Batch Log Inferensi Kasir (+ bersih-bersih cuplikan tidak terpakai di dataset-raw-temp)
 */
export async function deleteLogInferensiBatch({ log_ids = [] } = {}) {
  const uniqueIds = [...new Set((log_ids || []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new BadRequest('Daftar ID log tidak boleh kosong');
  }

  const { data: rows, error: fErr } = await supabaseAdmin
    .from('ai_log_inferensi')
    .select('id, foto_cuplikan')
    .in('id', uniqueIds);
  if (fErr) throw fErr;

  if (!rows || rows.length === 0) {
    return { jumlah_dihapus: 0 };
  }

  const candidatePaths = [
    ...new Set(
      rows
        .map((r) => r.foto_cuplikan)
        .filter((p) => p && typeof p === 'string' && p.startsWith('inferensi-log/') && !isProtectedStagingPath(p))
    ),
  ];

  const { error: delErr } = await supabaseAdmin.from('ai_log_inferensi').delete().in('id', uniqueIds);
  if (delErr) throw delErr;

  // Hapus file storage hanya jika tidak dipakai ai_sampel maupun log inferensi lain
  if (candidatePaths.length > 0) {
    const [{ data: usedSamples }, { data: usedOtherLogs }] = await Promise.all([
      supabaseAdmin.from('ai_sampel').select('path_supabase').in('path_supabase', candidatePaths),
      supabaseAdmin.from('ai_log_inferensi').select('foto_cuplikan').in('foto_cuplikan', candidatePaths),
    ]);

    const stillReferenced = new Set([
      ...(usedSamples || []).map((s) => s.path_supabase),
      ...(usedOtherLogs || []).map((l) => l.foto_cuplikan),
    ]);

    const removablePaths = candidatePaths.filter((p) => !stillReferenced.has(p));
    if (removablePaths.length > 0) {
      await Promise.resolve(supabaseAdmin.storage.from('dataset-raw-temp').remove(removablePaths)).catch(() => {});
    }
  }

  return { jumlah_dihapus: rows.length };
}
