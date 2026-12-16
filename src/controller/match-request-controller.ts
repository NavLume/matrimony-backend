import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  laterDecisionSchema,
  laterInputSchema,
  matchRequestInputSchema,
} from '../bo/match-request.js';
import type { MatchRequestService } from '../service/match-request-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const adminOnly = { roles: ['admin' as const] };
const connectionParams = z.object({ connectionId: z.uuid() });
const sideParams = connectionParams.extend({ profileId: z.uuid() });
/** `?for=` puts that client's side first (the client page the dialog was opened from). */
const forQuery = z.object({ for: z.uuid().optional() });

/** The two-sided match request (see bo/match-request.ts). Every answer is the whole request as the dialog shows it. */
export function registerMatchRequestController(
  app: FastifyInstance,
  requests: Pick<
    MatchRequestService,
    'view' | 'start' | 'update' | 'cancel' | 'askLater' | 'withdrawLater' | 'decideLater'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const write = { rateLimit: { max: 30, timeWindow: 60000 } };
  const base = '/api/v1/staff/connections/:connectionId/match-request';
  const of = (req: { params: unknown; query: unknown }) => ({
    connectionId: connectionParams.parse(req.params).connectionId,
    forProfileId: forQuery.parse(req.query ?? {}).for,
  });

  app.get(base, { config: staffOnly }, async (req, reply) => {
    const { connectionId, forProfileId } = of(req);
    reply.header('cache-control', 'no-store');
    return requests.view(actor(req), connectionId, forProfileId);
  });

  app.post(base, { config: { ...staffOnly, ...write } }, async (req, reply) => {
    const { connectionId, forProfileId } = of(req);
    const view = await requests.start(
      actor(req),
      connectionId,
      matchRequestInputSchema.parse(req.body ?? {}),
      req.id,
      forProfileId,
    );
    return reply.code(201).send(view);
  });

  app.put(base, { config: { ...staffOnly, ...write } }, async (req) => {
    const { connectionId, forProfileId } = of(req);
    return requests.update(
      actor(req),
      connectionId,
      matchRequestInputSchema.parse(req.body ?? {}),
      forProfileId,
    );
  });

  app.post(`${base}/cancel`, { config: { ...staffOnly, ...write } }, async (req) => {
    const { connectionId, forProfileId } = of(req);
    return requests.cancel(actor(req), connectionId, req.id, forProfileId);
  });

  app.post(
    `${base}/sides/:profileId/later`,
    { config: { ...staffOnly, ...write } },
    async (req) => {
      const params = sideParams.parse(req.params);
      return requests.askLater(
        actor(req),
        params.connectionId,
        params.profileId,
        laterInputSchema.parse(req.body),
        req.id,
        forQuery.parse(req.query ?? {}).for,
      );
    },
  );

  app.post(
    `${base}/sides/:profileId/later/withdraw`,
    { config: { ...staffOnly, ...write } },
    async (req) => {
      const params = sideParams.parse(req.params);
      return requests.withdrawLater(
        actor(req),
        params.connectionId,
        params.profileId,
        forQuery.parse(req.query ?? {}).for,
      );
    },
  );

  app.post(
    `${base}/sides/:profileId/later/decide`,
    { config: { ...adminOnly, ...write } },
    async (req) => {
      const params = sideParams.parse(req.params);
      return requests.decideLater(
        actor(req),
        params.connectionId,
        params.profileId,
        laterDecisionSchema.parse(req.body),
        req.id,
        forQuery.parse(req.query ?? {}).for,
      );
    },
  );
}
