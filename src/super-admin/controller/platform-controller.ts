import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  platformActivityQuerySchema,
  platformAuditQuerySchema,
  platformChatSchema,
  platformClientsQuerySchema,
  platformLeadsQuerySchema,
  platformLoginSchema,
  platformMonthQuerySchema,
  platformPasswordSchema,
  platformPeriodQuerySchema,
  platformReasonSchema,
  platformSettlementSchema,
  platformStatusSchema,
} from '../bo/platform.js';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../exception/app-error.js';
import { browserSecretSchema } from '../../io/http/contracts.js';
import type { PlatformAuthProcess } from '../process/platform-auth-process.js';
import type { PlatformService } from '../service/platform-service.js';
import '../../controller/context.js';

export interface PlatformRoutes {
  auth: Pick<PlatformAuthProcess, 'login' | 'authenticate' | 'logout' | 'changePassword'>;
  service: Pick<
    PlatformService,
    | 'overview'
    | 'agency'
    | 'leads'
    | 'clients'
    | 'money'
    | 'paymentFile'
    | 'dues'
    | 'addSettlement'
    | 'cancelSettlement'
    | 'staff'
    | 'activity'
    | 'setStatus'
    | 'setChat'
    | 'audit'
    | 'checks'
    | 'statement'
    | 'listViewed'
  >;
}

const cookieName = (config: AppConfig) =>
  `${config.NODE_ENV === 'production' ? '__Host-' : ''}matrimony-platform`;

/**
 * The check in front of every platform route (app.ts runs it first): only on the panel's own address, a change only from
 * the panel's own pages, and signed in unless the route is part of signing in.
 */
export async function guardPlatform(
  req: FastifyRequest,
  config: AppConfig,
  auth: Pick<PlatformAuthProcess, 'authenticate'>,
) {
  const host = req.headers.host?.toLowerCase();
  const [hostname] = (host ?? '').split(':');
  // The same answer an unknown address gets, so an agency's site does not say that a panel exists.
  if (!host || !config.PLATFORM_HOST || hostname !== config.PLATFORM_HOST)
    throw new AppError(404, 'TENANT_NOT_FOUND');
  if (config.NODE_ENV === 'production' && host !== hostname)
    throw new AppError(400, 'HOST_INVALID');
  req.canonicalOrigin = `${config.NODE_ENV === 'production' ? 'https' : 'http'}://${host}`;
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== req.canonicalOrigin)
    throw new AppError(403, 'ORIGIN_INVALID');
  if (req.routeOptions.config.platform === 'sign-in') return;
  req.operator = await auth.authenticate(sessionOf(req, config));
}

function sessionOf(req: FastifyRequest, config: AppConfig) {
  const parsed = browserSecretSchema.safeParse(req.cookies[cookieName(config)]);
  if (!parsed.success) throw new AppError(401, 'SESSION_INVALID');
  return parsed.data;
}

/** The platform owners' panel (see bo/platform.ts). None of these routes knows an agency account or its token. */
export function registerPlatformController(
  app: FastifyInstance,
  { auth, service }: PlatformRoutes,
  config: AppConfig,
) {
  const signIn = { platform: 'sign-in' as const, rateLimit: { max: 10, timeWindow: 60000 } };
  const operator = { platform: 'operator' as const, rateLimit: { max: 120, timeWindow: 60000 } };
  const cookie = {
    path: '/',
    httpOnly: true,
    secure: config.NODE_ENV === 'production',
    sameSite: 'strict' as const,
  };
  const keep = (reply: FastifyReply, id: string) => reply.setCookie(cookieName(config), id, cookie);
  const idParam = (req: FastifyRequest) => z.object({ id: z.uuid() }).parse(req.params).id;

  app.post('/api/v1/platform/auth/login', { config: signIn }, async (req, reply) => {
    const { sessionId, operator } = await auth.login(platformLoginSchema.parse(req.body), req.id);
    keep(reply, sessionId);
    return operator;
  });
  app.get(
    '/api/v1/platform/auth/session',
    { config: { ...signIn, rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req) => auth.authenticate(sessionOf(req, config)),
  );
  app.post('/api/v1/platform/auth/logout', { config: signIn }, async (req, reply) => {
    const parsed = browserSecretSchema.safeParse(req.cookies[cookieName(config)]);
    if (parsed.success) await auth.logout(parsed.data);
    return reply.clearCookie(cookieName(config), cookie).code(204).send();
  });
  app.put(
    '/api/v1/platform/auth/password',
    { config: { ...operator, rateLimit: { max: 10, timeWindow: 60000 } } },
    async (req, reply) => {
      const { sessionId } = await auth.changePassword(
        req.operator!,
        platformPasswordSchema.parse(req.body),
        req.id,
      );
      return keep(reply, sessionId).code(204).send();
    },
  );

  app.get('/api/v1/platform/overview', { config: operator }, async (req) =>
    service.overview(platformMonthQuerySchema.parse(req.query)),
  );
  // The pages that name people: who opened one is kept before it is shown.
  const named = async (req: FastifyRequest, id: string) =>
    service.listViewed(req.operator!, id, 'clients', false, req.id);
  app.get('/api/v1/platform/agencies/:id', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformMonthQuerySchema.parse(req.query)];
    await named(req, id);
    return service.agency(id, query);
  });
  app.get('/api/v1/platform/agencies/:id/leads', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformLeadsQuerySchema.parse(req.query)];
    await service.listViewed(req.operator!, id, 'leads', Boolean(query.q), req.id);
    return service.leads(id, query);
  });
  app.get('/api/v1/platform/agencies/:id/money', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformPeriodQuerySchema.parse(req.query)];
    await named(req, id);
    return service.money(id, query);
  });
  app.get('/api/v1/platform/agencies/:id/clients', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformClientsQuerySchema.parse(req.query)];
    await service.listViewed(req.operator!, id, 'clients', Boolean(query.q), req.id);
    return service.clients(id, query);
  });
  app.get('/api/v1/platform/agencies/:id/statement', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformMonthQuerySchema.parse(req.query)];
    await named(req, id);
    return service.statement(id, query);
  });
  app.get('/api/v1/platform/checks', { config: operator }, async (req) =>
    service.checks(req.operator!, req.id),
  );
  app.get(
    '/api/v1/platform/agencies/:id/payments/:paymentId/file',
    { config: { ...operator, rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req, reply) => {
      const { id, paymentId } = z.object({ id: z.uuid(), paymentId: z.uuid() }).parse(req.params);
      const file = await service.paymentFile(req.operator!, id, paymentId, req.id);
      return reply
        .header('content-type', file.mime)
        .header('content-disposition', 'inline; filename="receipt"')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store')
        .send(file.bytes);
    },
  );
  app.get('/api/v1/platform/agencies/:id/dues', { config: operator }, async (req) =>
    service.dues(idParam(req)),
  );
  app.post('/api/v1/platform/agencies/:id/settlements', { config: operator }, async (req) =>
    service.addSettlement(
      req.operator!,
      idParam(req),
      platformSettlementSchema.parse(req.body),
      req.id,
    ),
  );
  app.post(
    '/api/v1/platform/agencies/:id/settlements/:settlementId/cancel',
    { config: operator },
    async (req) => {
      const params = z.object({ id: z.uuid(), settlementId: z.uuid() }).parse(req.params);
      const { reason } = platformReasonSchema.parse(req.body);
      return service.cancelSettlement(
        req.operator!,
        params.id,
        params.settlementId,
        reason,
        req.id,
      );
    },
  );
  app.get('/api/v1/platform/agencies/:id/staff', { config: operator }, async (req) =>
    service.staff(idParam(req)),
  );
  app.get('/api/v1/platform/agencies/:id/activity', { config: operator }, async (req) => {
    const [id, query] = [idParam(req), platformActivityQuerySchema.parse(req.query)];
    await named(req, id);
    return service.activity(id, query);
  });
  app.put('/api/v1/platform/agencies/:id/status', { config: operator }, async (req) =>
    service.setStatus(req.operator!, idParam(req), platformStatusSchema.parse(req.body), req.id),
  );
  app.put('/api/v1/platform/agencies/:id/chat', { config: operator }, async (req) =>
    service.setChat(req.operator!, idParam(req), platformChatSchema.parse(req.body), req.id),
  );
  app.get('/api/v1/platform/audit', { config: operator }, async (req) =>
    service.audit(req.operator!, platformAuditQuerySchema.parse(req.query), req.id),
  );
}
