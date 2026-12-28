import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { matchAnswersSchema, matchLinkInputSchema, matchTokenSchema } from '../bo/match-link.js';
import { AppError } from '../exception/app-error.js';
import type { MatchLinkProcess } from '../process/match-link-process.js';
import type { MatchLinkService } from '../service/match-link-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const write = { rateLimit: { max: 30, timeWindow: 60000 } };
// Per address: phones on one mobile network share an address, so it is wide; a link has about 59 random bits.
const visitor = { public: true, rateLimit: { max: 300, timeWindow: 600000 } };
// Every visit on a link for many brings three new answers, so an address gets fewer of those.
const visits = { public: true, rateLimit: { max: 100, timeWindow: 3600000 } };
const idParams = z.object({ id: z.uuid() });
const tokenParams = z.object({ token: matchTokenSchema });

/** Match links: staff make and stop them; the person who got one opens it and answers (bo/match-link.ts). */
export function registerMatchLinkController(
  app: FastifyInstance,
  service: Pick<MatchLinkService, 'list' | 'create' | 'close'>,
  process: Pick<MatchLinkProcess, 'open' | 'visit' | 'answer'>,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const sameOrigin = (req: FastifyRequest) => {
    if (req.headers.origin !== req.canonicalOrigin) throw new AppError(403, 'ORIGIN_INVALID');
  };

  // POST, not GET: a messenger that fetches the address to draw a preview must not count as the person opening it.
  app.post('/api/v1/public/match-links/:token/open', { config: visitor }, async (req, reply) => {
    sameOrigin(req);
    const { token } = tokenParams.parse(req.params);
    return reply
      .header('cache-control', 'no-store')
      .send(await process.open(req.tenant!.id, token));
  });

  app.post('/api/v1/public/match-links/:token/answers', { config: visitor }, async (req, reply) => {
    sameOrigin(req);
    const { token } = tokenParams.parse(req.params);
    return reply
      .header('cache-control', 'no-store')
      .send(await process.answer(req.tenant!.id, token, matchAnswersSchema.parse(req.body)));
  });

  app.post('/api/v1/public/match-links/:token/visits', { config: visits }, async (req, reply) => {
    sameOrigin(req);
    const { token } = tokenParams.parse(req.params);
    return reply
      .code(201)
      .header('cache-control', 'no-store')
      .send(await process.visit(req.tenant!.id, token, matchAnswersSchema.parse(req.body)));
  });

  app.get('/api/v1/staff/match-links', { config: staffOnly }, async (req) => ({
    links: await service.list(actor(req)),
  }));

  app.post(
    '/api/v1/staff/match-links',
    { config: { ...staffOnly, ...write } },
    async (req, reply) =>
      reply.code(201).send({
        link: await service.create(actor(req), matchLinkInputSchema.parse(req.body), req.id),
      }),
  );

  app.post(
    '/api/v1/staff/match-links/:id/close',
    { config: { ...staffOnly, ...write } },
    async (req) => ({
      link: await service.close(actor(req), idParams.parse(req.params).id, req.id),
    }),
  );
}
