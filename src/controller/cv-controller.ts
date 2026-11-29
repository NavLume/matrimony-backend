import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { CV_TYPES, MAX_CV_BYTES, isWordType, reviewCvSchema, type CvType } from '../bo/cv.js';
import { AppError } from '../exception/app-error.js';
import { cvInfoResponse, cvStateResponse } from '../factory/cv-response.js';
import type { CvProcess } from '../process/cv-process.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const memberOnly = { roles: ['member' as const] };
const staffOnly = { roles: ['admin' as const, 'agent' as const] };
const profileParams = z.object({ profileId: z.uuid() });
const memberOrGuardian = { roles: ['member' as const, 'guardian' as const] };
const candidateParams = z.object({ candidateId: z.uuid() });
const whichQuery = z.object({ which: z.enum(['current', 'replacement']).default('current') });

/**
 * The body is the file itself: a PDF, a JPEG or PNG photo, or a Word document, by its declared type (the bytes are
 * checked again in the process). JPEG and PNG bodies come through the photo routes' parser, which reads them the same
 * way, so the type is checked here too.
 */
const fileBody = (req: {
  body: unknown;
  headers: Record<string, unknown>;
}): { bytes: Buffer; type: string } => {
  const declared = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!Buffer.isBuffer(req.body) || !CV_TYPES.some((type) => declared.startsWith(type))) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  return { bytes: req.body, type: declared };
};

/**
 * A CV file goes out with headers that keep a browser from running or guessing at anything in it. PDFs and photos
 * may be shown in the page; Word files are always a download.
 */
function sendFile(reply: FastifyReply, file: { bytes: Buffer; fileName: string; mimeType: CvType }) {
  const disposition = isWordType(file.mimeType) ? 'attachment' : 'inline';
  return reply
    .header('content-type', file.mimeType)
    .header(
      'content-disposition',
      `${disposition}; filename="biodata"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    )
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('cache-control', 'private, no-store')
    .send(file.bytes);
}

/**
 * A profile's CV. A member keeps their own; staff keep one for a client they run and approve what a
 * member uploaded; a connected member may read the other person's. The file itself is the request
 * body (a PDF), like photos.
 */
export function registerCvController(
  app: FastifyInstance,
  cvs: Pick<
    CvProcess,
    'state' | 'upload' | 'remove' | 'review' | 'file' | 'fileOfConnection' | 'infoOfConnection'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });
  const fileName = (headers: Record<string, unknown>) =>
    typeof headers['x-file-name'] === 'string' ? headers['x-file-name'] : undefined;
  const upload = { rateLimit: { max: 10, timeWindow: 60000 } };

  // PDF and Word here; JPEG and PNG are read by the photo routes' parser (registered first, same 5 MB limit).
  app.addContentTypeParser(
    CV_TYPES.filter((type) => !type.startsWith('image/')),
    { parseAs: 'buffer', bodyLimit: MAX_CV_BYTES },
    (_req, body, done) => done(null, body),
  );

  // ---- a member's own CV ------------------------------------------------------------------
  app.get('/api/v1/me/profile/cv', { config: memberOnly }, async (req) =>
    cvStateResponse(await cvs.state(actor(req), { kind: 'own' })),
  );

  app.put(
    '/api/v1/me/profile/cv',
    { config: { ...memberOnly, ...upload }, bodyLimit: MAX_CV_BYTES },
    async (req) => {
      return cvStateResponse(
        await (() => {
          const body = fileBody(req);
          return cvs.upload(
            actor(req),
            { kind: 'own' },
            body.bytes,
            fileName(req.headers),
            req.id,
            body.type,
          );
        })(),
      );
    },
  );

  app.delete('/api/v1/me/profile/cv', { config: memberOnly }, async (req) =>
    cvStateResponse(await cvs.remove(actor(req), { kind: 'own' }, req.id)),
  );

  app.get('/api/v1/me/profile/cv/file', { config: memberOnly }, async (req, reply) =>
    sendFile(reply, await cvs.file(actor(req), { kind: 'own' }, whichQuery.parse(req.query).which)),
  );

  // ---- a connected person's CV --------------------------------------------------------------
  app.get('/api/v1/me/matches/:candidateId/cv', { config: memberOrGuardian }, async (req) =>
    cvInfoResponse(
      await cvs.infoOfConnection(actor(req), candidateParams.parse(req.params).candidateId),
    ),
  );

  app.get(
    '/api/v1/me/matches/:candidateId/cv/file',
    { config: memberOrGuardian },
    async (req, reply) =>
      sendFile(
        reply,
        await cvs.fileOfConnection(actor(req), candidateParams.parse(req.params).candidateId),
      ),
  );

  // ---- staff, for the clients they look after -------------------------------------------------
  app.get('/api/v1/staff/clients/:profileId/cv', { config: staffOnly }, async (req) =>
    cvStateResponse(
      await cvs.state(actor(req), {
        kind: 'client',
        profileId: profileParams.parse(req.params).profileId,
      }),
    ),
  );

  app.put(
    '/api/v1/staff/clients/:profileId/cv',
    { config: { ...staffOnly, ...upload }, bodyLimit: MAX_CV_BYTES },
    async (req) => {
      const { profileId } = profileParams.parse(req.params);
      const body = fileBody(req);
      return cvStateResponse(
        await cvs.upload(
          actor(req),
          { kind: 'client', profileId },
          body.bytes,
          fileName(req.headers),
          req.id,
          body.type,
        ),
      );
    },
  );

  app.delete('/api/v1/staff/clients/:profileId/cv', { config: staffOnly }, async (req) =>
    cvStateResponse(
      await cvs.remove(
        actor(req),
        { kind: 'client', profileId: profileParams.parse(req.params).profileId },
        req.id,
      ),
    ),
  );

  app.get('/api/v1/staff/clients/:profileId/cv/file', { config: staffOnly }, async (req, reply) =>
    sendFile(
      reply,
      await cvs.file(
        actor(req),
        { kind: 'client', profileId: profileParams.parse(req.params).profileId },
        whichQuery.parse(req.query).which,
      ),
    ),
  );

  app.post('/api/v1/staff/clients/:profileId/cv/review', { config: staffOnly }, async (req) => {
    const body = reviewCvSchema.parse(req.body);
    return cvStateResponse(
      await cvs.review(
        actor(req),
        profileParams.parse(req.params).profileId,
        body.decision === 'approve',
        body.notes ?? null,
        req.id,
      ),
    );
  });
}
