import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerConsole } from '../admin/assets.js';
import { AdminSessions } from '../admin/session.js';
import type { Service } from '../runtime/service.js';
import { registerErrorHandlers } from './http.js';
import { registerAdminEntryRoutes } from './routes/admin-entries.js';
import { registerAdminOperationRoutes } from './routes/admin-operations.js';
import { registerAdminSettingsRoutes } from './routes/admin-settings.js';
import { registerAdminTaskRoutes } from './routes/admin-tasks.js';
import { registerDigestPublicRoutes } from './routes/digest.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerWebhookRoutes } from './routes/webhook.js';

export { equalSecret } from '../shared/http.js';
export { validSignature } from './http.js';

export function buildServer(service: Service) {
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024 * 1024,
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) =>
    done(null, body),
  );
  registerErrorHandlers(app, service.logger);
  registerHealthRoutes(app, service);
  registerWebhookRoutes(app, service);
  registerDigestPublicRoutes(app, service);

  if (service.config.server.admin_token) {
    registerConsole(app);
    const sessions = new AdminSessions(service);
    sessions.register(app);
    void app.register(
      async (admin) => {
        admin.addHook('onRequest', async (request, reply) => {
          reply.header('Cache-Control', 'no-store');
          sessions.authorize(request);
        });
        registerAdminEntryRoutes(admin, service);
        registerAdminTaskRoutes(admin, service);
        registerAdminSettingsRoutes(admin, service);
        registerAdminOperationRoutes(admin, service);
      },
      { prefix: '/admin' },
    );
  }
  return app;
}
