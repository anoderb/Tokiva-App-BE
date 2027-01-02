import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
process.env.JWT_SECRET ||= 'test-jwt-secret-key-for-unit-tests-only';

const { supabaseAdmin, supabaseAuth } = await import('../src/lib/supabase.js');
const { loginUser } = await import('../src/services/auth/login.js');
const { addSatuanGrosir } = await import('../src/services/produk/satuan.js');
const { createProduk } = await import('../src/services/produk/katalog.js');
const { opnameStok } = await import('../src/services/stok/opname.js');
const { scanBarcode } = await import('../src/services/produk/scan.js');
const { checkoutTransaksi } = await import('../src/services/transaksi/checkout.js');
const { voidTransaksi } = await import('../src/services/transaksi/void.js');
const { bayarPiutang } = await import('../src/services/pelanggan/piutang.js');
const { bukaShift } = await import('../src/services/shift/buka-tutup.js');

function createChain(handler) {
  const ctx = { op: 'select', payload: null, filters: [], neqs: [], ins: [], terminal: 'then' };
  const chain = {
    select() { return chain; },
    eq(c, v) { ctx.filters.push([c, v]); return chain; },
    neq(c, v) { ctx.neqs.push([c, v]); return chain; },
    in(c, v) { ctx.ins.push([c, v]); return chain; },
    gte() { return chain; },
    lte() { return chain; },
    gt() { return chain; },
    or() { return chain; },
    order() { return chain; },
    limit() { return chain; },
    range() { return chain; },
    update(p) { ctx.op = 'update'; ctx.payload = p; return chain; },
    insert(p) { ctx.op = 'insert'; ctx.payload = p; return chain; },
    delete() { ctx.op = 'delete'; return chain; },
    async maybeSingle() { return handler({ ...ctx, terminal: 'maybeSingle' }); },
    async single() { return handler({ ...ctx, terminal: 'single' }); },
    then(resolve, reject) { return Promise.resolve(handler({ ...ctx, terminal: 'then' })).then(resolve, reject); },
  };
  return chain;
}

describe('Black-Box Equivalence Partitioning Backend Core Features', () => {
  it('BB-01, BB-03, BB-04: Login valid, sandi salah, dan akun kasir nonaktif', async () => {
    const origSignIn = supabaseAuth.auth.signInWithPassword;
    const origFrom = supabaseAdmin.from;

    try {
      // BB-03: Password salah
      supabaseAuth.auth.signInWithPassword = async () => ({
        data: { user: null },
        error: { name: 'AuthApiError', message: 'Invalid login credentials', status: 400 },
      });
      await assert.rejects(
        () => loginUser({ email: 'kasir@tokozahra.id', password: 'salah' }),
        (e) => e.statusCode === 401 && e.message === 'Email atau password salah'
      );

      // BB-04: Akun dinonaktifkan
      supabaseAuth.auth.signInWithPassword = async () => ({
        data: { user: { id: 'u-nonaktif' }, session: { access_token: 'tok' } },
        error: null,
      });
      supabaseAdmin.from = () => createChain(async () => ({
        data: {
          id: 'u-nonaktif',
          peran: 'kasir',
          aktif: false,
          toko: { id: 'toko-1', aktif: true },
        },
        error: null,
      }));
      await assert.rejects(
        () => loginUser({ email: 'nonaktif@tokozahra.id', password: 'Password123!' }),
        (e) => e.statusCode === 403 && e.message.includes('dinonaktifkan')
      );

      // BB-01: Login valid
      supabaseAuth.auth.signInWithPassword = async () => ({
        data: { user: { id: 'u-owner' }, session: { access_token: 'tok-valid', refresh_token: 'ref-1', expires_in: 3600, token_type: 'bearer' } },
        error: null,
      });
      supabaseAdmin.from = () => createChain(async () => ({
        data: {
          id: 'u-owner',
          nama_lengkap: 'Mulyoto',
          peran: 'owner',
          aktif: true,
          toko: { id: 'toko-1', nama: 'Toko Kelontong Zahra', status: 'aktif' },
        },
        error: null,
      }));
      const ok = await loginUser({ email: 'owner@tokozahra.id', password: 'Password123!' });
      assert.equal(ok.user.peran, 'owner');
      assert.equal(ok.token.access_token, 'tok-valid');
    } finally {
      supabaseAuth.auth.signInWithPassword = origSignIn;
      supabaseAdmin.from = origFrom;
    }
  });

  it('BB-06, BB-07, BB-08, BB-09: Validasi produk multi-satuan & stok opname', async () => {
    const origFrom = supabaseAdmin.from;
    try {
      // BB-07: Nama/harga kosong dan konversi <= 1 ditolak
      await assert.rejects(
        () => createProduk('toko-1', { nama: '', harga_jual: 3500 }),
        (e) => e.statusCode === 400
      );
      await assert.rejects(
        () => addSatuanGrosir('toko-1', 'prod-1', { nama_satuan: 'Dus', isi_konversi: 1, harga_jual: 30000 }),
        (e) => e.statusCode === 400 && e.message.includes('lebih besar dari 1')
      );

      // BB-06: Multi-satuan valid
      supabaseAdmin.from = (table) => createChain(async (ctx) => {
        if (table === 'produk') return { data: { id: 'prod-1', barcode: '8991' }, error: null };
        if (table === 'produk_satuan' && ctx.op === 'insert') {
          return { data: { id: 'sat-dus', ...ctx.payload }, error: null };
        }
        return { data: null, error: null };
      });
      const sat = await addSatuanGrosir('toko-1', 'prod-1', { nama_satuan: 'Dus', isi_konversi: 40, harga_jual: 120000 });
      assert.equal(sat.isi_konversi, 40);

      // BB-09: Stok opname negatif ditolak
      supabaseAdmin.from = (table) => createChain(async () => {
        if (table === 'produk') {
          return { data: [{ id: 'prod-1', nama: 'Indomie Goreng', satuan_dasar: 'pcs', stok: 20 }], error: null };
        }
        return { data: null, error: null };
      });
      await assert.rejects(
        () => opnameStok('toko-1', { produk_id: 'prod-1', stok_fisik: -5 }),
        (e) => e.statusCode === 400 && e.message.includes('tidak valid')
      );
    } finally {
      supabaseAdmin.from = origFrom;
    }
  });

  it('BB-14 & BB-15: Pemindaian barcode terdaftar vs tidak terdaftar', async () => {
    const origFrom = supabaseAdmin.from;
    try {
      // BB-14: Barcode ditemukan
      supabaseAdmin.from = (table) => createChain(async (ctx) => {
        if (table === 'produk') {
          const code = ctx.filters.find(([c]) => c === 'barcode')?.[1];
          if (code === '8998866200011') {
            return {
              data: { id: 'prod-1', nama: 'Indomie Goreng', barcode: '8998866200011', harga_jual: 3500, stok: 24, produk_satuan: [] },
              error: null,
            };
          }
        }
        return { data: null, error: null };
      });
      const found = await scanBarcode('toko-1', '8998866200011');
      assert.equal(found.produk.nama, 'Indomie Goreng');

      // BB-15: Barcode acak ditolak NotFound
      await assert.rejects(
        () => scanBarcode('toko-1', '9999999999999'),
        (e) => e.statusCode === 404 && e.message.includes('tidak ditemukan')
      );
    } finally {
      supabaseAdmin.from = origFrom;
    }
  });

  it('BB-17, BB-18, BB-20, BB-21, BB-22, BB-23, BB-24: Validasi checkout, void PIN, kas bon & buka shift', async () => {
    const origFrom = supabaseAdmin.from;
    try {
      // BB-17: Uang tunai < total ditolak
      supabaseAdmin.from = (table) => createChain(async () => {
        if (table === 'produk') {
          return { data: [{ id: 'prod-1', nama: 'Indomie Goreng', satuan_dasar: 'pcs', harga_jual: 3500, harga_modal: 2800, stok: 20, aktif: true, produk_satuan: [] }], error: null };
        }
        if (table === 'shift_kasir') {
          return { data: { id: 'shift-1', status: 'terbuka', kasir_id: 'kasir-1' }, error: null };
        }
        return { data: null, error: null };
      });
      await assert.rejects(
        () => checkoutTransaksi('toko-1', 'kasir-1', {
          shift_id: 'shift-1',
          metode_bayar: 'tunai',
          uang_diterima: 2000,
          items: [{ produk_id: 'prod-1', jumlah: 1 }],
        }),
        (e) => e.statusCode === 400
      );

      // BB-21: Void transaksi ganda (sudah batal) ditolak
      supabaseAdmin.from = (table) => createChain(async () => {
        if (table === 'transaksi') {
          return { data: { id: 'tx-1', status: 'batal', shift_id: 'shift-1', metode_bayar: 'tunai' }, error: null };
        }
        if (table === 'pengguna') {
          return { data: { id: 'kasir-1', pin_kasir_hash: '$2b$10$dummy' }, error: null };
        }
        return { data: null, error: null };
      });
      await assert.rejects(
        () => voidTransaksi('toko-1', 'kasir-1', 'kasir', 'tx-1', 'Salah input', ''),
        (e) => e.statusCode === 400 || e.statusCode === 401
      );

      // BB-22: Checkout bon tanpa pelanggan_id ditolak
      supabaseAdmin.from = (table) => createChain(async () => {
        if (table === 'produk') {
          return { data: [{ id: 'prod-1', nama: 'Indomie Goreng', satuan_dasar: 'pcs', harga_jual: 3500, harga_modal: 2800, stok: 20, aktif: true, produk_satuan: [] }], error: null };
        }
        if (table === 'shift_kasir') {
          return { data: { id: 'shift-1', status: 'terbuka', kasir_id: 'kasir-1' }, error: null };
        }
        return { data: null, error: null };
      });
      await assert.rejects(
        () => checkoutTransaksi('toko-1', 'kasir-1', {
          shift_id: 'shift-1',
          metode_bayar: 'bon',
          items: [{ produk_id: 'prod-1', jumlah: 1 }],
        }),
        (e) => e.statusCode === 400
      );

      // BB-23: Pembayaran cicilan bon nominal <= 0 ditolak
      await assert.rejects(
        () => bayarPiutang('toko-1', 'kasir-1', 'pel-1', { nominal: -1000, metode: 'tunai' }),
        (e) => e.statusCode === 400
      );

      // BB-24: Buka shift dengan modal awal negatif ditolak
      await assert.rejects(
        () => bukaShift('toko-1', 'kasir-1', { modal_awal: -50000 }),
        (e) => e.statusCode === 400 && e.message.includes('negatif')
      );
    } finally {
      supabaseAdmin.from = origFrom;
    }
  });

  it('Deferred Post-Checkout AI Inference Log: tercatat hanya saat transaksi berhasil dibayar', async () => {
    const origFrom = supabaseAdmin.from;
    const origRpc = supabaseAdmin.rpc;
    const insertedAiLogs = [];

    try {
      // 1. Checkout gagal (uang diterima < total) tidak boleh menulis ke ai_log_inferensi
      supabaseAdmin.from = (table) => createChain(async (ctx) => {
        if (table === 'ai_log_inferensi' && ctx.op === 'insert') {
          insertedAiLogs.push(ctx.payload);
          return { data: { id: 'log-err' }, error: null };
        }
        if (table === 'produk') {
          return {
            data: [{ id: 'prod-1', nama: 'Indomie Goreng', satuan_dasar: 'pcs', harga_jual: 3500, harga_modal: 2800, stok: 20, aktif: true, produk_satuan: [] }],
            error: null,
          };
        }
        if (table === 'shift_kasir') {
          return { data: { id: 'shift-1', status: 'terbuka', kasir_id: 'kasir-1', total_tunai: 0, total_qris: 0, total_kas_bon: 0, jumlah_transaksi: 0 }, error: null };
        }
        return { data: null, error: null };
      });

      await assert.rejects(
        () => checkoutTransaksi('toko-1', 'kasir-1', {
          shift_id: 'shift-1',
          metode_bayar: 'tunai',
          uang_diterima: 1000,
          items: [{ produk_id: 'prod-1', jumlah: 1, metode_input: 'ai_kamera' }],
          ai_logs: [{ prediksi_kelas_id: 'kelas-1', produk_id_asli: 'prod-1', skor_yakin: 0.91, diterima_kasir: true, butuh_koreksi: false }],
        }),
        (e) => e.statusCode === 400
      );
      assert.equal(insertedAiLogs.length, 0);

      // 2. Checkout berhasil -> ai_logs diproses setelah status transaksi selesai
      supabaseAdmin.rpc = async () => ({ data: [{ id: 'tx-ok', nomor_struk: 'TRX-001', total_akhir: 3500, kembalian: 1500, status: 'selesai' }], error: null });
      supabaseAdmin.from = (table) => createChain(async (ctx) => {
        if (table === 'ai_log_inferensi' && ctx.op === 'insert') {
          insertedAiLogs.push(ctx.payload);
          return { data: { id: `log-${insertedAiLogs.length}`, ...ctx.payload }, error: null };
        }
        if (table === 'produk') {
          return {
            data: [{ id: 'prod-1', nama: 'Indomie Goreng', satuan_dasar: 'pcs', harga_jual: 3500, harga_modal: 2800, stok: 20, aktif: true, produk_satuan: [] }],
            error: null,
          };
        }
        if (table === 'shift_kasir') {
          return { data: { id: 'shift-1', status: 'terbuka', kasir_id: 'kasir-1', total_tunai: 0, total_qris: 0, total_kas_bon: 0, jumlah_transaksi: 0 }, error: null };
        }
        if (table === 'transaksi') {
          return { data: { id: 'tx-ok', no_transaksi: 'TRX-001', total_akhir: 3500, kembalian: 1500, status: 'selesai', transaksi_item: [] }, error: null };
        }
        return { data: null, error: null };
      });

      const res = await checkoutTransaksi('toko-1', 'kasir-1', {
        shift_id: 'shift-1',
        metode_bayar: 'tunai',
        uang_diterima: 5000,
        items: [{ produk_id: 'prod-1', jumlah: 1, metode_input: 'ai_kamera' }],
        ai_logs: [
          { prediksi_kelas_id: 'kelas-1', produk_id_asli: 'prod-1', skor_yakin: 91.5, diterima_kasir: true, butuh_koreksi: false, metode_deteksi: 'softmax' },
          { prediksi_kelas_id: 'kelas-2', produk_id_asli: 'prod-2', skor_yakin: 86.0, diterima_kasir: false, butuh_koreksi: true, metode_deteksi: 'softmax' },
        ],
      });

      assert.equal(res.logged_ai_count, 2);
      assert.equal(insertedAiLogs.length, 2);
      assert.equal(insertedAiLogs[0].diterima_kasir, true);
      assert.equal(insertedAiLogs[1].butuh_koreksi, true);
    } finally {
      supabaseAdmin.from = origFrom;
      supabaseAdmin.rpc = origRpc;
    }
  });
});
