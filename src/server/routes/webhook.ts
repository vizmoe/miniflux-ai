import type { FastifyInstance } from 'fastify';
import type { Service } from '../../runtime/service.js';
import { parseJsonBody, validSignature } from '../http.js';

export function registerWebhookRoutes(
  app: FastifyInstance,
  service: Service,
): void {
  if (!service.config.ingestion.webhook.enabled) return;
  app.post('/webhook/miniflux', async (request, reply) => {
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    if (
      !validSignature(
        body,
        request.headers['x-miniflux-signature'],
        service.config.ingestion.webhook.secret!,
      )
    )
      return reply.code(401).send({ code: 'invalid_signature' });
    if (request.headers['x-miniflux-event-type'] !== 'new_entries')
      return reply.code(204).send();
    try {
      if (!service.binding.open || service.repository.cursor() === undefined)
        return reply.code(503).send({ code: 'ingestion_not_ready' });
      await service.ingest.webhook(parseJsonBody(body));
      service.logger.log('info', 'webhook_admitted', {
        request_id: request.id,
      });
      return reply.code(204).send();
    } catch {
      service.logger.log('warn', 'webhook_rejected', {
        request_id: request.id,
      });
      return reply.code(503).send({ code: 'webhook_admission_failed' });
    }
  });
}
