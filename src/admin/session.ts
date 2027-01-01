import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import { AdminSessionStore } from '../db/sessions.js';
import { ApiError } from '../shared/errors.js';
import { equalSecret } from '../shared/http.js';

export interface AdminSessionContext {
  config: {
    server: {
      admin_token: string | null;
      public_url: string | null;
    };
  };
  db: Database;
}

const lifetime = 12 * 60 * 60 * 1000;
const cookieName = 'mfai_admin';
export class AdminSessions {
  private readonly failures = new Map<
    string,
    { count: number; until: number }
  >();
  private readonly store: AdminSessionStore;
  constructor(private readonly service: AdminSessionContext) {
    this.store = new AdminSessionStore(service.db);
  }
  private token(request: FastifyRequest): string {
    return (
      (request.headers.cookie ?? '')
        .split(';')
        .map((v) => v.trim())
        .find((v) => v.startsWith(`${cookieName}=`))
        ?.slice(cookieName.length + 1) ?? ''
    );
  }
  private hash(token: string): string {
    return createHmac('sha256', this.service.config.server.admin_token!)
      .update(token)
      .digest('hex');
  }
  private forwardedProto(request: FastifyRequest): string {
    const header = request.headers['x-forwarded-proto'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    const proto = raw?.split(',')[0]?.trim().toLowerCase();
    return proto === 'http' || proto === 'https' ? proto : request.protocol;
  }
  private origin(request: FastifyRequest): string {
    if (this.service.config.server.public_url)
      return new URL(this.service.config.server.public_url).origin;
    const host = request.headers.host;
    if (!host) throw new Error('missing_host');
    return new URL(`${this.forwardedProto(request)}://${host}`).origin;
  }
  sameOrigin(request: FastifyRequest): void {
    let valid = false;
    try {
      valid =
        new URL(request.headers.origin ?? '').origin === this.origin(request);
    } catch {
      /* no origin */
    }
    if (!valid || request.headers['sec-fetch-site'] === 'cross-site')
      throw new ApiError(403, 'origin_rejected');
  }
  private cookie(request: FastifyRequest, token: string, age: number): string {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${this.origin(request).startsWith('https:') ? '; Secure' : ''}`;
  }
  private validSecret(value: string): boolean {
    return equalSecret(value, this.service.config.server.admin_token!);
  }
  authorize(request: FastifyRequest): void {
    if (!this.service.config.server.admin_token) {
      if (request.headers['sec-fetch-site'] === 'cross-site')
        throw new ApiError(403, 'origin_rejected');
      if (
        !['GET', 'HEAD'].includes(request.method) &&
        request.headers.origin !== undefined
      )
        this.sameOrigin(request);
      return;
    }
    const bearer = request.headers.authorization;
    if (bearer) {
      if (!bearer.startsWith('Bearer ') || !this.validSecret(bearer.slice(7)))
        throw new ApiError(401, 'unauthorized');
      return;
    }
    const token = this.token(request);
    const expiresAt = /^[\da-f]{64}$/.test(token)
      ? this.store.findExpiry(this.hash(token))
      : undefined;
    if (!expiresAt || expiresAt <= Date.now())
      throw new ApiError(401, 'unauthorized');
    if (!['GET', 'HEAD'].includes(request.method)) this.sameOrigin(request);
    if (request.headers['sec-fetch-site'] === 'cross-site')
      throw new ApiError(403, 'origin_rejected');
  }
  register(app: FastifyInstance): void {
    app.post('/auth/session', { bodyLimit: 8192 }, async (request, reply) => {
      if (!this.service.config.server.admin_token)
        throw new ApiError(404, 'not_found');
      this.sameOrigin(request);
      const now = Date.now();
      for (const [ip, value] of this.failures)
        if (value.until <= now) this.failures.delete(ip);
      const attempt = this.failures.get(request.ip);
      if ((attempt?.count ?? 0) >= 10) {
        reply.header('Retry-After', '900');
        throw new ApiError(429, 'login_rate_limited');
      }
      let body: unknown;
      try {
        body = JSON.parse((request.body as Buffer).toString('utf8'));
      } catch {
        throw new ApiError(400, 'invalid_json');
      }
      const { token } = z
        .object({ token: z.string().min(1).max(4096) })
        .strict()
        .parse(body);
      if (!this.validSecret(token)) {
        if (!attempt && this.failures.size >= 1024)
          this.failures.delete(this.failures.keys().next().value!);
        this.failures.set(request.ip, {
          count: (attempt?.count ?? 0) + 1,
          until: attempt?.until ?? now + 900000,
        });
        throw new ApiError(401, 'unauthorized');
      }
      this.failures.delete(request.ip);
      const session = randomBytes(32).toString('hex');
      this.store.replace(
        this.hash(this.token(request)),
        this.hash(session),
        now,
        now + lifetime,
      );
      return reply
        .header('Cache-Control', 'no-store')
        .header('Set-Cookie', this.cookie(request, session, lifetime / 1000))
        .code(201)
        .send({ authenticated: true });
    });
    app.delete('/auth/session', async (request, reply) => {
      if (!this.service.config.server.admin_token)
        throw new ApiError(404, 'not_found');
      this.sameOrigin(request);
      this.store.delete(this.hash(this.token(request)));
      return reply
        .header('Cache-Control', 'no-store')
        .header('Set-Cookie', this.cookie(request, '', 0))
        .code(204)
        .send();
    });
  }
}
