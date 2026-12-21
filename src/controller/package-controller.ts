import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  assignPackageSchema,
  packageInputSchema,
  packageOrderSchema,
} from '../bo/membership-package.js';
import type { PackageService } from '../service/package-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const adminOnly = { roles: ['admin' as const] };
const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const memberOnly = { roles: ['member' as const] };
const write = { rateLimit: { max: 30, timeWindow: 60000 } };
const idParams = z.object({ id: z.uuid() });
const clientParams = z.object({ profileId: z.uuid() });

/** Membership packages: the admin's list, the public site, a client's package (docs/features/membership-packages.md). */
export function registerPackageController(
  app: FastifyInstance,
  packages: Pick<
    PackageService,
    | 'publicList'
    | 'adminList'
    | 'create'
    | 'update'
    | 'remove'
    | 'reorder'
    | 'clientView'
    | 'assign'
    | 'end'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });

  app.get(
    '/api/v1/public/packages',
    { config: { public: true, rateLimit: { max: 1200, timeWindow: 60000 } } },
    async (req) => ({ packages: await packages.publicList(req.tenant!.id) }),
  );

  app.get('/api/v1/admin/packages', { config: adminOnly }, async (req) => ({
    packages: await packages.adminList(actor(req)),
  }));
  app.post('/api/v1/admin/packages', { config: { ...adminOnly, ...write } }, async (req, reply) =>
    reply.code(201).send({
      packages: await packages.create(actor(req), packageInputSchema.parse(req.body), req.id),
    }),
  );
  // Registered before /:id so "order" is never read as an id.
  app.put('/api/v1/admin/packages/order', { config: { ...adminOnly, ...write } }, async (req) => ({
    packages: await packages.reorder(actor(req), packageOrderSchema.parse(req.body).ids, req.id),
  }));
  app.put('/api/v1/admin/packages/:id', { config: { ...adminOnly, ...write } }, async (req) => ({
    packages: await packages.update(
      actor(req),
      idParams.parse(req.params).id,
      packageInputSchema.parse(req.body),
      req.id,
    ),
  }));
  app.delete('/api/v1/admin/packages/:id', { config: { ...adminOnly, ...write } }, async (req) => ({
    packages: await packages.remove(actor(req), idParams.parse(req.params).id, req.id),
  }));

  app.get('/api/v1/staff/clients/:profileId/package', { config: staffOnly }, async (req) =>
    packages.clientView(actor(req), {
      kind: 'client',
      profileId: clientParams.parse(req.params).profileId,
    }),
  );
  app.put(
    '/api/v1/staff/clients/:profileId/package',
    { config: { ...staffOnly, ...write } },
    async (req) =>
      packages.assign(
        actor(req),
        clientParams.parse(req.params).profileId,
        assignPackageSchema.parse(req.body).packageId,
        req.id,
      ),
  );
  app.delete(
    '/api/v1/staff/clients/:profileId/package',
    { config: { ...staffOnly, ...write } },
    async (req) => packages.end(actor(req), clientParams.parse(req.params).profileId, req.id),
  );

  app.get('/api/v1/me/package', { config: memberOnly }, async (req) =>
    packages.clientView(actor(req), { kind: 'own' }),
  );
}
