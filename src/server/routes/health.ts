import type { FastifyInstance } from 'fastify';
import type { Service } from '../../runtime/service.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  service: Service,
): void {
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply) => {
    const ready = await service.ready();
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  app.get('/metrics', async (_request, reply) => {
    service.metrics.refresh(service.repository, service.digest.status());
    return reply
      .type(service.metrics.registry.contentType)
      .send(await service.metrics.registry.metrics());
  });
}
