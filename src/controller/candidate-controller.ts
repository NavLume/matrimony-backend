import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { candidateListQuerySchema, passInputSchema } from '../bo/candidate.js';
import { browseQuerySchema } from '../bo/candidate-browse.js';
import { fitCountQuerySchema } from '../bo/fit-count.js';
import { readinessOverrideSchema } from '../bo/readiness.js';
import { candidateIdsSchema, settingsInputSchema } from '../bo/release.js';
import {
  browseResponse,
  candidateListResponse,
  generationResponse,
  outcomeResponse,
  personInFullResponse,
  settingsResponse,
} from '../factory/candidate-response.js';
import type { CandidateService } from '../service/candidate-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const params = z.object({ profileId: z.uuid() });

/**
 * The candidate list of a client, for staff. What each may reach is decided by the service (an agent
 * only their own clients). Nothing here is ever sent to the client the list is about.
 */
export function registerCandidateController(
  app: FastifyInstance,
  candidates: Pick<
    CandidateService,
    | 'generate'
    | 'browse'
    | 'pick'
    | 'person'
    | 'list'
    | 'settings'
    | 'saveSettings'
    | 'release'
    | 'remove'
    | 'readiness'
    | 'overrideReadiness'
    | 'pass'
    | 'passOwn'
    | 'passedOwn'
    | 'fitCount'
    | 'seenOwn'
    | 'unpass'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const id = (req: { params: unknown }) => params.parse(req.params).profileId;

  app.post(
    '/api/v1/staff/clients/:profileId/candidates/generate',
    { config: staffOnly },
    async (req) => generationResponse(await candidates.generate(actor(req), id(req))),
  );

  app.get('/api/v1/staff/clients/:profileId/candidates', { config: staffOnly }, async (req) =>
    candidateListResponse(
      await candidates.list(actor(req), id(req), candidateListQuerySchema.parse(req.query)),
    ),
  );

  app.get('/api/v1/staff/clients/:profileId/release-settings', { config: staffOnly }, async (req) =>
    settingsResponse(await candidates.settings(actor(req), id(req))),
  );

  app.put('/api/v1/staff/clients/:profileId/release-settings', { config: staffOnly }, async (req) =>
    settingsResponse(
      await candidates.saveSettings(
        actor(req),
        id(req),
        settingsInputSchema.parse(req.body),
        req.id,
      ),
    ),
  );

  app.post(
    '/api/v1/staff/clients/:profileId/candidates/release',
    { config: staffOnly },
    async (req) =>
      outcomeResponse(
        await candidates.release(actor(req), id(req), candidateIdsSchema.parse(req.body), req.id),
      ),
  );

  // Every published profile, past the client's preferences, for staff to choose from by hand (15 December 2026).
  app.get(
    '/api/v1/staff/clients/:profileId/candidates/browse',
    { config: staffOnly },
    async (req) =>
      browseResponse(
        await candidates.browse(actor(req), id(req), browseQuerySchema.parse(req.query)),
      ),
  );

  app.post('/api/v1/staff/clients/:profileId/candidates/pick', { config: staffOnly }, async (req) =>
    outcomeResponse(
      await candidates.pick(actor(req), id(req), candidateIdsSchema.parse(req.body), req.id),
    ),
  );

  app.post(
    '/api/v1/staff/clients/:profileId/candidates/remove',
    { config: staffOnly },
    async (req) =>
      outcomeResponse(
        await candidates.remove(actor(req), id(req), candidateIdsSchema.parse(req.body), req.id),
      ),
  );

  const pair = z.object({ profileId: z.uuid(), candidateId: z.uuid() });
  const candidate = z.object({ candidateId: z.uuid() });

  // The client's own "no, thank you" to a profile in their window.
  app.post(
    '/api/v1/me/matches/:candidateId/pass',
    { config: { roles: ['member' as const] } },
    async (req, reply) => {
      await candidates.passOwn(
        actor(req),
        candidate.parse(req.params).candidateId,
        passInputSchema.parse(req.body ?? {}),
        req.id,
      );
      return reply.code(204).send();
    },
  );

  // "N profiles fit you": a number only, never a list. The unsaved answers come in the query so it follows typing.
  app.get(
    '/api/v1/me/preferences/fit-count',
    { config: { roles: ['member' as const], rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req, reply) => {
      const result = await candidates.fitCount(actor(req), fitCountQuerySchema.parse(req.query));
      return reply.header('Cache-Control', 'no-store').send(result ?? { count: null, few: false });
    },
  );

  // The profiles the member said no to, for their "You said no" list (static path, matched before :candidateId).
  app.get('/api/v1/me/matches/passed', { config: { roles: ['member' as const] } }, async (req) => ({
    items: await candidates.passedOwn(actor(req)),
  }));

  // The member opened a profile in their window: it is no longer "New".
  app.post(
    '/api/v1/me/matches/:candidateId/seen',
    { config: { roles: ['member' as const] } },
    async (req, reply) => {
      await candidates.seenOwn(actor(req), candidate.parse(req.params).candidateId);
      return reply.code(204).send();
    },
  );

  // One person in full while staff choose for a client; how to reach them only for their own agent and admins.
  app.get(
    '/api/v1/staff/clients/:profileId/candidates/:candidateId/person',
    { config: staffOnly },
    async (req, reply) => {
      const { profileId, candidateId } = pair.parse(req.params);
      const person = await candidates.person(actor(req), profileId, candidateId);
      return reply.header('Cache-Control', 'no-store').send(personInFullResponse(person));
    },
  );

  // Staff record it for the client (who asked by phone or in the office), and undo it.
  app.post(
    '/api/v1/staff/clients/:profileId/candidates/:candidateId/pass',
    { config: staffOnly },
    async (req, reply) => {
      const { profileId, candidateId } = pair.parse(req.params);
      await candidates.pass(
        actor(req),
        profileId,
        candidateId,
        passInputSchema.parse(req.body ?? {}),
        req.id,
      );
      return reply.code(204).send();
    },
  );

  app.post(
    '/api/v1/staff/clients/:profileId/candidates/:candidateId/unpass',
    { config: staffOnly },
    async (req, reply) => {
      const { profileId, candidateId } = pair.parse(req.params);
      await candidates.unpass(actor(req), profileId, candidateId, req.id);
      return reply.code(204).send();
    },
  );

  app.get('/api/v1/staff/clients/:profileId/readiness', { config: staffOnly }, async (req) =>
    candidates.readiness(actor(req), id(req)),
  );

  app.put(
    '/api/v1/staff/clients/:profileId/readiness-override',
    { config: { roles: ['admin' as const] } },
    async (req) =>
      candidates.overrideReadiness(
        actor(req),
        id(req),
        readinessOverrideSchema.parse(req.body),
        req.id,
      ),
  );
}
