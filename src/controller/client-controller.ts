import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  assignmentSchema,
  clientInputSchema,
  clientListQuerySchema,
  handOverSchema,
  staffBranchSchema,
  staffPhoneSchema,
  staffStatusSchema,
  statusChangeSchema,
} from '../bo/client.js';
import {
  clientDetailResponse,
  assignmentsResponse,
  clientPageResponse,
  clientStepsResponse,
  staffListResponse,
  staffMemberResponse,
} from '../factory/client-response.js';
import type { ClientService } from '../service/client-service.js';
import { personResponse } from '../factory/profile-response.js';
import type { ProfileActor, ProfileService } from '../service/profile-service.js';
import './context.js';

const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const adminOnly = { roles: ['admin' as const] };
const params = z.object({ profileId: z.uuid() });
const submitSchema = z.object({ version: z.number().int().min(1) }).strict();

/**
 * Staff managing their clients. Admins and agents only; what each may reach is decided by the
 * service (an agent only their own clients, only an admin assigns).
 */
export function registerClientController(
  app: FastifyInstance,
  clients: Pick<
    ClientService,
    | 'list'
    | 'detail'
    | 'create'
    | 'save'
    | 'submit'
    | 'requestEdit'
    | 'cancelPending'
    | 'changeStatus'
    | 'assign'
    | 'setStaffStatus'
    | 'setStaffBranch'
    | 'setStaffPhone'
    | 'handOver'
    | 'assignments'
    | 'listStaff'
    | 'steps'
  >,
  phoneChecks?: Pick<ProfileService, 'phoneCheck' | 'confirmPhone' | 'person'>,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  // Dates of birth are judged against today when the request arrives.
  const input = (body: unknown) => clientInputSchema(new Date()).parse(body);
  const id = (req: { params: unknown }) => params.parse(req.params).profileId;

  app.get('/api/v1/staff/clients', { config: staffOnly }, async (req) =>
    clientPageResponse(await clients.list(actor(req), clientListQuerySchema.parse(req.query))),
  );

  app.get('/api/v1/staff/clients/steps', { config: staffOnly }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return clientStepsResponse(await clients.steps(actor(req)));
  });

  app.post('/api/v1/staff/clients', { config: staffOnly }, async (req, reply) => {
    const created = await clients.create(actor(req), input(req.body), req.id);
    return reply.code(201).send(clientDetailResponse(created.detail));
  });

  app.get('/api/v1/staff/clients/:profileId', { config: staffOnly }, async (req) =>
    clientDetailResponse(await clients.detail(actor(req), id(req))),
  );

  app.put('/api/v1/staff/clients/:profileId', { config: staffOnly }, async (req) =>
    clientDetailResponse(await clients.save(actor(req), id(req), input(req.body), req.id)),
  );

  // Whether the client's mobile number has been reached (registering never sends a code for it).
  if (phoneChecks) {
    // Any profile's biodata, read only and without contact details, for staff weighing a candidate.
    app.get('/api/v1/staff/people/:profileId', { config: staffOnly }, async (req) =>
      personResponse(await phoneChecks.person(actor(req), id(req))),
    );

    app.get('/api/v1/staff/clients/:profileId/phone-check', { config: staffOnly }, async (req) =>
      phoneChecks.phoneCheck(actor(req), id(req)),
    );
    app.post('/api/v1/staff/clients/:profileId/phone-check', { config: staffOnly }, async (req) =>
      phoneChecks.confirmPhone(actor(req), id(req)),
    );
  }

  app.post('/api/v1/staff/clients/:profileId/submit', { config: staffOnly }, async (req) =>
    clientDetailResponse(
      await clients.submit(actor(req), id(req), submitSchema.parse(req.body).version, req.id),
    ),
  );

  app.post('/api/v1/staff/clients/:profileId/edit-requests', { config: staffOnly }, async (req) =>
    clientDetailResponse(await clients.requestEdit(actor(req), id(req), input(req.body), req.id)),
  );

  app.delete(
    '/api/v1/staff/clients/:profileId/pending-review',
    { config: staffOnly },
    async (req) => clientDetailResponse(await clients.cancelPending(actor(req), id(req), req.id)),
  );

  app.post('/api/v1/staff/clients/:profileId/status', { config: staffOnly }, async (req) => {
    const change = statusChangeSchema.parse(req.body);
    return clientDetailResponse(
      await clients.changeStatus(actor(req), id(req), change.status, change.version, req.id),
    );
  });

  app.put('/api/v1/staff/clients/:profileId/assignment', { config: adminOnly }, async (req) =>
    clientDetailResponse(
      await clients.assign(actor(req), id(req), assignmentSchema.parse(req.body).agentId, req.id),
    ),
  );

  // Who has looked after a client: admins, and the agent who looks after them now.
  app.get('/api/v1/staff/clients/:profileId/assignments', { config: staffOnly }, async (req) =>
    assignmentsResponse(await clients.assignments(actor(req), id(req))),
  );

  const staffParams = z.object({ accountId: z.uuid() });
  // Turn a staff account off or on. Not yourself, and never the last admin.
  app.put('/api/v1/admin/staff/:accountId/status', { config: adminOnly }, async (req) =>
    staffMemberResponse(
      await clients.setStaffStatus(
        actor(req),
        staffParams.parse(req.params).accountId,
        staffStatusSchema.parse(req.body).status,
        req.id,
      ),
    ),
  );

  // The office a staff member works at (a client's office is their agent's), or none.
  app.put('/api/v1/admin/staff/:accountId/branch', { config: adminOnly }, async (req) =>
    staffMemberResponse(
      await clients.setStaffBranch(
        actor(req),
        staffParams.parse(req.params).accountId,
        staffBranchSchema.parse(req.body).branch,
        req.id,
      ),
    ),
  );

  // The work number a client of this staff member sees in their Call sheet, or none.
  app.put('/api/v1/admin/staff/:accountId/phone', { config: adminOnly }, async (req) =>
    staffMemberResponse(
      await clients.setStaffPhone(
        actor(req),
        staffParams.parse(req.params).accountId,
        staffPhoneSchema.parse(req.body).phone,
        req.id,
      ),
    ),
  );

  // Hand every client of one agent to another, or to nobody.
  app.post('/api/v1/admin/staff/:accountId/hand-over', { config: adminOnly }, async (req) =>
    clients.handOver(
      actor(req),
      staffParams.parse(req.params).accountId,
      handOverSchema.parse(req.body).toAgentId,
      req.id,
    ),
  );

  // The people an admin may hand clients to.
  app.get('/api/v1/admin/staff', { config: adminOnly }, async (req) =>
    staffListResponse(await clients.listStaff(actor(req))),
  );
}
