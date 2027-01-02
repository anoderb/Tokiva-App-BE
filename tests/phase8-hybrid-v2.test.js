import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key';

test('Phase 8 Hybrid AI v2 Track Isolation & Embedding Helpers', async (t) => {
  await t.test('getTrackConfig isolates v1 and v2 notebooks, kernels, state files, and dirs', async () => {
    const { getTrackConfig, normalizeTrack } = await import('../src/services/ai/kaggle-config.js');
    assert.equal(normalizeTrack(undefined), 'v1');
    assert.equal(normalizeTrack('v2'), 'v2');

    const v1 = getTrackConfig('v1');
    const v2 = getTrackConfig('v2');
    assert.notEqual(v1.notebookPath, v2.notebookPath);
    assert.notEqual(v1.kernelSlug, v2.kernelSlug);
    assert.notEqual(v1.pushDir, v2.pushDir);
    assert.notEqual(v1.outputDir, v2.outputDir);
    assert.notEqual(v1.stateFile, v2.stateFile);
    assert.notEqual(v1.cloudStatePath, v2.cloudStatePath);
    assert.equal(v1.versionPrefix, 'v1');
    assert.equal(v2.versionPrefix, 'v2');
  });

  await t.test('normalizeConfig preserves target_track and defaults safely to v1', async () => {
    const { normalizeConfig } = await import('../src/services/ai/automation-store.js');
    const cfgDefault = normalizeConfig({});
    assert.equal(cfgDefault.training.target_track, 'v1');
    const cfgV2 = normalizeConfig({ training: { target_track: 'v2' } });
    assert.equal(cfgV2.training.target_track, 'v2');
    const cfgInvalid = normalizeConfig({ training: { target_track: 'v99' } });
    assert.equal(cfgInvalid.training.target_track, 'v1');
  });

  await t.test('l2NormalizeVector and validateEmbeddingPayload normalize to unit vector', async () => {
    const { l2NormalizeVector, validateEmbeddingPayload } = await import('../src/services/ai/embedding.js');
    const unit = l2NormalizeVector([3, 4]);
    assert.ok(Math.abs(unit[0] - 0.6) < 1e-5);
    assert.ok(Math.abs(unit[1] - 0.8) < 1e-5);

    const raw16 = Array.from({ length: 16 }, (_, idx) => (idx === 0 ? 3 : idx === 1 ? 4 : 0));
    const validated = validateEmbeddingPayload({ centroid: raw16, prototypes: [raw16] }, 16);
    assert.equal(validated.dimensi, 16);
    assert.equal(validated.embedding.prototypes.length, 1);
    assert.ok(Math.abs(validated.embedding.centroid[0] - 0.6) < 1e-5);
    assert.throws(() => validateEmbeddingPayload({ centroid: raw16 }, 256));
  });

  await t.test('parseClassLabels supports array, index->label, and inverted label->index formats', async () => {
    const { parseClassLabels } = await import('../src/services/ai/helpers.js');
    assert.deepEqual(parseClassLabels(['a', 'b']), ['a', 'b']);
    assert.deepEqual(parseClassLabels({ '1': 'b', '0': 'a' }), ['a', 'b']);
    assert.deepEqual(parseClassLabels({ b: 1, a: 0 }), ['a', 'b']);
    assert.deepEqual(parseClassLabels({ b: '1', a: '0' }), ['a', 'b']);
  });

  await t.test('v2 and v1 Kaggle notebooks use correct class.json order and v2 includes TFJS runtime shims', () => {
    const nbV1Path = path.resolve(process.cwd(), 'kaggle/model-training-fix-mobilenet-cbam.ipynb');
    const nbPath = path.resolve(process.cwd(), 'kaggle/model-training-v2-hybrid-embedding.ipynb');
    assert.ok(fs.existsSync(nbPath));
    const nb = JSON.parse(fs.readFileSync(nbPath, 'utf-8'));
    const allSrc = nb.cells.map((c) => (c.source || []).join('')).join('\n');
    assert.ok(allSrc.includes('E1_MobileNetV3'));
    assert.ok(allSrc.includes('E2_MobileNetV3_CBAM'));
    assert.ok(allSrc.includes('L2NormalizeLayer'));
    assert.ok(allSrc.includes('build_dual_output_model'));
    assert.ok(allSrc.includes('class_centroids.json'));
    assert.ok(allSrc.includes('embedding_meta.json'));
    assert.ok(allSrc.includes('for name, idx in CLASS_TO_INDEX.items()'));
    assert.ok(!allSrc.includes('for idx, name in CLASS_TO_INDEX.items()'));
    assert.ok(allSrc.includes('setuptools'));
    assert.ok(allSrc.includes('tensorflow_hub'));
    if (fs.existsSync(nbV1Path)) {
      const nbV1 = JSON.parse(fs.readFileSync(nbV1Path, 'utf-8'));
      const srcV1 = nbV1.cells.map((c) => (c.source || []).join('')).join('\n');
      assert.ok(srcV1.includes('for name, idx in CLASS_TO_INDEX.items()'));
      assert.ok(!srcV1.includes('for idx, name in CLASS_TO_INDEX.items()'));
    }
  });

  await t.test('recountKelasMetrics accepts string ID without splitting characters and counts only verified samples', async () => {
    const { supabaseAdmin } = await import('../src/lib/supabase.js');
    const { recountKelasMetrics } = await import('../src/services/ai/helpers.js');
    const origFrom = supabaseAdmin.from;
    const queriedIds = [];

    const makeChain = (handler) => {
      const filters = {};
      const chain = {
        select() { return chain; },
        eq(col, val) { filters[col] = val; return chain; },
        neq(col, val) { filters[`neq_${col}`] = val; return chain; },
        update(payload) { filters.updatePayload = payload; return chain; },
        maybeSingle() { return Promise.resolve(handler(filters)); },
        then(resolve, reject) { return Promise.resolve(handler(filters)).then(resolve, reject); },
      };
      return chain;
    };

    supabaseAdmin.from = (table) =>
      makeChain((f) => {
        if (f.kelas_id) queriedIds.push(f.kelas_id);
        if (table === 'ai_sampel') {
          if (f.terverifikasi === false) return { count: 2 };
          if (f.lokasi_simpan === 'huggingface') return { count: 16 };
          if (f.neq_lokasi_simpan === 'huggingface') return { count: 4 };
          return { count: 20 };
        }
        if (table === 'ai_kelas' && f.updatePayload) {
          return { data: { id: f.id, kode_kelas: 'mie-sedaap', ...f.updatePayload } };
        }
        return { data: { target_foto: 200 } };
      });

    try {
      const res = await recountKelasMetrics('kelas-uuid-123');
      assert.ok(queriedIds.every((id) => id === 'kelas-uuid-123'));
      assert.equal(res.total_foto, 20);
      assert.equal(res.jml_supabase, 4);
      assert.equal(res.jml_hf, 16);
    } finally {
      supabaseAdmin.from = origFrom;
    }
  });
});
