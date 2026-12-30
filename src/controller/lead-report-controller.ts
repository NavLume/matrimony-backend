import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  biodataChoiceSchema,
  biodataDownloadSchema,
  leadFunnelQuerySchema,
  visitInputSchema,
} from '../bo/lead-report.js';
import { AppError } from '../exception/app-error.js';
import type { LeadReportService } from '../service/lead-report-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const adminOnly = { roles: ['admin' as const] };

/** The lead funnel (admin), and the public visit counter (bo/lead-report.ts). */
export function registerLeadReportController(
  app: FastifyInstance,
  reports: Pick<
    LeadReportService,
    'recordVisit' | 'recordBiodataDownload' | 'recordBiodataChoice' | 'funnel'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const ownHost = (req: FastifyRequest) => {
    try {
      return new URL(req.canonicalOrigin).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return null;
    }
  };

  // One arrival on the public site, counted by source only. Same-origin, and limited per address.
  app.post(
    '/api/v1/public/visits',
    { config: { public: true, rateLimit: { max: 120, timeWindow: 60000 } } },
    async (req, reply) => {
      if (req.headers.origin !== req.canonicalOrigin) throw new AppError(403, 'ORIGIN_INVALID');
      await reports.recordVisit(
        req.tenant!.id,
        visitInputSchema.parse(req.body ?? {}).origin,
        ownHost(req),
      );
      return reply.code(204).send();
    },
  );

  // One biodata downloaded from the free biodata maker: the design and the kind of file, never what is in it.
  app.post(
    '/api/v1/public/biodata-downloads',
    { config: { public: true, rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req, reply) => {
      if (req.headers.origin !== req.canonicalOrigin) throw new AppError(403, 'ORIGIN_INVALID');
      await reports.recordBiodataDownload(req.tenant!.id, biodataDownloadSchema.parse(req.body));
      return reply.code(204).send();
    },
  );

  // What was chosen after that download, or that a registration form was sent from there. Only the choice is counted.
  app.post(
    '/api/v1/public/biodata-choices',
    { config: { public: true, rateLimit: { max: 60, timeWindow: 60000 } } },
    async (req, reply) => {
      if (req.headers.origin !== req.canonicalOrigin) throw new AppError(403, 'ORIGIN_INVALID');
      await reports.recordBiodataChoice(req.tenant!.id, biodataChoiceSchema.parse(req.body).choice);
      return reply.code(204).send();
    },
  );

  app.get('/api/v1/admin/reports/leads', { config: adminOnly }, async (req) =>
    reports.funnel(actor(req), leadFunnelQuerySchema.parse(req.query)),
  );
}
