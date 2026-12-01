import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  adminBlogQuerySchema,
  blogPostInputSchema,
  MAX_BLOG_IMAGE_BYTES,
  publicBlogQuerySchema,
} from '../bo/blog.js';
import { AppError } from '../exception/app-error.js';
import { isImageWidth, resizedImage } from '../security/image-processor.js';
import type { BlogService } from '../service/blog-service.js';
import type { ProfileActor } from '../service/profile-service.js';
import './context.js';

const adminOnly = { roles: ['admin' as const] };
const write = { rateLimit: { max: 30, timeWindow: 60000 } };
const idParams = z.object({ id: z.uuid() });
const slugParams = z.object({ slug: z.string().max(80) });
const fileParams = z.object({ file: z.string().max(80) });
const widthQuery = z
  .object({ w: z.coerce.number().int().refine(isImageWidth, 'Unsupported width').optional() })
  .strict();
/** Public reads: every page view asks for a list or a post and several pictures. */
const publicRead = { max: 1200, timeWindow: 60000 };

/** The blog: the admin's editor and the public pages (bo/blog.ts). */
export function registerBlogController(
  app: FastifyInstance,
  blog: Pick<
    BlogService,
    | 'list'
    | 'get'
    | 'create'
    | 'update'
    | 'publish'
    | 'unpublish'
    | 'remove'
    | 'addImage'
    | 'adminImage'
    | 'publicList'
    | 'publicPost'
    | 'publicImage'
  >,
) {
  const actor = (req: {
    principal: { agencyId: string; id: string; role: ProfileActor['role'] } | null;
  }): ProfileActor => ({
    agencyId: req.principal!.agencyId,
    accountId: req.principal!.id,
    role: req.principal!.role,
  });

  app.get('/api/v1/admin/blog/posts', { config: adminOnly }, async (req) => ({
    posts: await blog.list(actor(req), adminBlogQuerySchema.parse(req.query ?? {})),
  }));

  app.post('/api/v1/admin/blog/posts', { config: { ...adminOnly, ...write } }, async (req, reply) =>
    reply.code(201).send({
      post: await blog.create(actor(req), blogPostInputSchema.parse(req.body ?? {}), req.id),
    }),
  );

  app.get('/api/v1/admin/blog/posts/:id', { config: adminOnly }, async (req) => ({
    post: await blog.get(actor(req), idParams.parse(req.params).id),
  }));

  app.put('/api/v1/admin/blog/posts/:id', { config: { ...adminOnly, ...write } }, async (req) => ({
    post: await blog.update(
      actor(req),
      idParams.parse(req.params).id,
      blogPostInputSchema.parse(req.body ?? {}),
      req.id,
    ),
  }));

  app.post(
    '/api/v1/admin/blog/posts/:id/publish',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      post: await blog.publish(actor(req), idParams.parse(req.params).id, req.id),
    }),
  );

  app.post(
    '/api/v1/admin/blog/posts/:id/unpublish',
    { config: { ...adminOnly, ...write } },
    async (req) => ({
      post: await blog.unpublish(actor(req), idParams.parse(req.params).id, req.id),
    }),
  );

  app.delete(
    '/api/v1/admin/blog/posts/:id',
    { config: { ...adminOnly, ...write } },
    async (req, reply) => {
      await blog.remove(actor(req), idParams.parse(req.params).id, req.id);
      return reply.code(204).send();
    },
  );

  // The picture is the request body itself, like the other site pictures; its real type is checked when processed.
  app.post(
    '/api/v1/admin/blog/posts/:id/images',
    {
      config: { ...adminOnly, rateLimit: { max: 20, timeWindow: 60000 } },
      bodyLimit: MAX_BLOG_IMAGE_BYTES,
    },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE');
      return reply.code(201).send({
        image: await blog.addImage(actor(req), idParams.parse(req.params).id, req.body),
      });
    },
  );

  app.get('/api/v1/admin/blog/images/:file', { config: adminOnly }, async (req, reply) => {
    const { file } = fileParams.parse(req.params);
    const { w } = widthQuery.parse(req.query ?? {});
    const bytes = await blog.adminImage(actor(req), file);
    if (!bytes) throw new AppError(404, 'NOT_FOUND');
    return reply
      .header('content-type', 'image/webp')
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .send(w ? await resizedImage(`${req.principal!.agencyId}/blog/${file}`, bytes, w) : bytes);
  });

  // ----- Public -----

  app.get(
    '/api/v1/public/blog/posts',
    { config: { public: true, rateLimit: publicRead } },
    async (req) => blog.publicList(req.tenant!.id, publicBlogQuerySchema.parse(req.query ?? {})),
  );

  app.get(
    '/api/v1/public/blog/posts/:slug',
    { config: { public: true, rateLimit: publicRead } },
    async (req) => {
      const post = await blog.publicPost(req.tenant!.id, slugParams.parse(req.params).slug);
      if (!post) throw new AppError(404, 'BLOG_POST_NOT_FOUND');
      return { post };
    },
  );

  app.get(
    '/api/v1/public/blog-images/:file',
    { config: { public: true, rateLimit: publicRead } },
    async (req, reply) => {
      const { file } = fileParams.parse(req.params);
      const { w } = widthQuery.parse(req.query ?? {});
      const bytes = await blog.publicImage(req.tenant!.id, file);
      if (!bytes) throw new AppError(404, 'NOT_FOUND');
      // Not cached for long: unpublishing a post must make its pictures vanish too.
      return reply
        .header('content-type', 'image/webp')
        .header('cache-control', 'public, max-age=300')
        .header('x-content-type-options', 'nosniff')
        .send(w ? await resizedImage(`${req.tenant!.id}/blog/${file}`, bytes, w) : bytes);
    },
  );
}
