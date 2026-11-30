import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  candidateListQuerySchema,
  passInputSchema,
  passRequestAnswerSchema,
} from '../bo/candidate.js';
import { readinessOverrideSchema } from '../bo/readiness.js';
import { candidateIdsSchema, settingsInputSchema } from '../bo/release.js';
import {
  candidateListResponse,
  generationResponse,
  outcomeResponse,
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
    | 'passRequests'
    | 'answerPassRequest'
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

  // The profiles the member said no to, for their "You said no" list (static path, matched before :candidateId).
  app.get('/api/v1/me/matches/passed', { config: { roles: ['member' as const] } }, async (req) => ({
    items: await candidates.passedOwn(actor(req)),
  }));

  // Members' "no, thank you" answers waiting for staff (an agent's own clients, an admin's every client).
  app.get('/api/v1/staff/pass-requests', { config: staffOnly }, async (req) => ({
    items: await candidates.passRequests(actor(req)),
  }));

  // Staff approve or turn down a member's "no, thank you".
  app.post(
    '/api/v1/staff/clients/:profileId/candidates/:candidateId/pass-request',
    { config: staffOnly },
    async (req, reply) => {
      const { profileId, candidateId } = pair.parse(req.params);
      await candidates.answerPassRequest(
        actor(req),
        profileId,
        candidateId,
        passRequestAnswerSchema.parse(req.body ?? {}),
        req.id,
      );
      return reply.code(204).send();
    },
  );

  // The member opened a profile in their window: it is no longer "New".
  app.post(
    '/api/v1/me/matches/:candidateId/seen',
    { config: { roles: ['member' as const] } },
    async (req, reply) => {
      await candidates.seenOwn(actor(req), candidate.parse(req.params).candidateId);
      return reply.code(204).send();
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
