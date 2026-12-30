import {
  getAdminPlatformSettings,
  updateAdminPlatformSettings,
} from '../../services/admin/pengaturan.js';
import { adminSchema } from '../../schemas/admin.js';
import { ok } from '../../utils/response.js';

export default async function adminPengaturanRoutes(app) {
  app.get('/pengaturan', { schema: adminSchema.getPengaturanPlatform }, async (_req, reply) => {
    const data = await getAdminPlatformSettings();
    return ok(reply, data);
  });

  app.put('/pengaturan', { schema: adminSchema.updatePengaturanPlatform }, async (req, reply) => {
    const data = await updateAdminPlatformSettings(req.user?.id, req.body);
    const statusText = data.registrasi_terbuka ? 'diaktifkan' : 'dinonaktifkan';
    return ok(reply, data, `Pendaftaran toko mandiri berhasil ${statusText}`);
  });
}
