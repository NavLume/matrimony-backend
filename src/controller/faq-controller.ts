import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { faqItemInputSchema, faqOrderSchema, faqTopicInputSchema } from '../bo/faq.js';
import type { FaqService } from '../service/faq-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const adminOnly = { roles: ['admin' as const] };
const write = { rateLimit: { max: 60, timeWindow: 60000 } };
const idParams = z.object({ id: z.uuid() });

/** The public FAQ and the admin's list of topics and questions. */
export function registerFaqController(
  app: FastifyInstance,
  faq: Pick<
    FaqService,
    | 'publicList'
    | 'adminList'
    | 'createTopic'
    | 'updateTopic'
    | 'removeTopic'
    | 'reorderTopics'
    | 'createItem'
    | 'updateItem'
    | 'removeItem'
    | 'reorderItems'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const id = (params: unknown) => idParams.parse(params).id;

  app.get(
    '/api/v1/public/faq',
    { config: { public: true, rateLimit: { max: 1200, timeWindow: 60000 } } },
    async (req) => ({ topics: await faq.publicList(req.tenant!.id) }),
  );

  app.get('/api/v1/admin/faq', { config: adminOnly }, async (req) => ({
    topics: await faq.adminList(actor(req)),
  }));

  app.post('/api/v1/admin/faq/topics', { config: { ...adminOnly, ...write } }, async (req, reply) =>
    reply.code(201).send({
      topics: await faq.createTopic(actor(req), faqTopicInputSchema.parse(req.body), req.id),
    }),
  );
  // Registered before /:id so "order" is never read as an id.
  app.put(
    '/api/v1/admin/faq/topics/order',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      topics: await faq.reorderTopics(actor(req), faqOrderSchema.parse(req.body).ids, req.id),
    }),
  );
  app.put('/api/v1/admin/faq/topics/:id', { config: { ...adminOnly, ...write } }, async (req) => ({
    topics: await faq.updateTopic(
      actor(req),
      id(req.params),
      faqTopicInputSchema.parse(req.body),
      req.id,
    ),
  }));
  app.delete(
    '/api/v1/admin/faq/topics/:id',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      topics: await faq.removeTopic(actor(req), id(req.params), req.id),
    }),
  );
  app.put(
    '/api/v1/admin/faq/topics/:id/order',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      topics: await faq.reorderItems(
        actor(req),
        id(req.params),
        faqOrderSchema.parse(req.body).ids,
        req.id,
      ),
    }),
  );

  app.post('/api/v1/admin/faq/items', { config: { ...adminOnly, ...write } }, async (req, reply) =>
    reply.code(201).send({
      topics: await faq.createItem(actor(req), faqItemInputSchema.parse(req.body), req.id),
    }),
  );
  app.put('/api/v1/admin/faq/items/:id', { config: { ...adminOnly, ...write } }, async (req) => ({
    topics: await faq.updateItem(
      actor(req),
      id(req.params),
      faqItemInputSchema.parse(req.body),
      req.id,
    ),
  }));
  app.delete(
    '/api/v1/admin/faq/items/:id',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      topics: await faq.removeItem(actor(req), id(req.params), req.id),
    }),
  );
}
