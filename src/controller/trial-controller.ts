import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { trialPickSchema, trialSlotSchema } from '../bo/trial.js';
import type { TrialProcess } from '../process/trial-process.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const memberOnly = { roles: ['member' as const] };
const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const slotParams = z.object({ slot: trialSlotSchema });
const clientParams = z.object({ profileId: z.uuid() });
const pickParams = z.object({ profileId: z.uuid(), slot: trialSlotSchema });
const imageQuery = z.object({ size: z.enum(['full', 'thumb']).default('thumb') });

/** The trial before activation (WP10). Off unless the agency switched it on; see `bo/trial.ts`. */
export function registerTrialController(
  app: FastifyInstance,
  trials: Pick<TrialProcess, 'member' | 'photo' | 'staff' | 'setPick' | 'open'>,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });

  // Every read is logged as a view, so it is never cached.
  app.get('/api/v1/me/trial', { config: memberOnly }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return trials.member(actor(req));
  });

  app.get('/api/v1/me/trial/:slot/photo', { config: memberOnly }, async (req, reply) => {
    const { slot } = slotParams.parse(req.params);
    const { size } = imageQuery.parse(req.query);
    const bytes = await trials.photo(actor(req), slot, size);
    // Private and brief: the adviser may swap the card at any time, and a clear photo carries this viewer's code.
    return reply
      .header('content-type', 'image/webp')
      .header('cache-control', 'private, max-age=60')
      .send(bytes);
  });

  app.post('/api/v1/me/trial/:slot/open', { config: memberOnly }, async (req) =>
    trials.open(actor(req), slotParams.parse(req.params).slot, req.id),
  );

  app.get('/api/v1/staff/clients/:profileId/trial', { config: staffOnly }, async (req) =>
    trials.staff(actor(req), clientParams.parse(req.params).profileId),
  );

  app.put('/api/v1/staff/clients/:profileId/trial/:slot', { config: staffOnly }, async (req) => {
    const { profileId, slot } = pickParams.parse(req.params);
    return trials.setPick(actor(req), profileId, slot, trialPickSchema.parse(req.body), req.id);
  });
}
