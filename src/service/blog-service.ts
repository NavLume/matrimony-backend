import { randomBytes, randomUUID } from 'node:crypto';
import {
  BLOG_IMAGE_FILE,
  blogImageFile,
  blogImageUrl,
  dhakaDay,
  dhakaDayStart,
  imageRefs,
  MAX_IMAGES_PER_POST,
  MAX_BLOG_IMAGE_BYTES,
  PUBLIC_PAGE_SIZE,
  publishProblems,
  slugify,
  type AdminBlogListItem,
  type AdminBlogPost,
  type AdminBlogQuery,
  type BlogImage,
  type BlogPostInput,
  type PublicBlogList,
  type PublicBlogPost,
  type PublicBlogQuery,
} from '../bo/blog.js';
import type { WorkflowEvent } from '../bo/event.js';
import type { BlogDbService, BlogUnit } from '../db/service/blog-db-service.js';
import type { BlogPostFields } from '../db/raw/repository/blog-repository.js';
import { AppError } from '../exception/app-error.js';
import { processBlogImage } from '../security/image-processor.js';
import type { FileStorage } from '../storage/service/file-storage.js';
import type { ProfileActor } from './profile-service.js';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RELATED = 3;

/**
 * The agency's blog (see bo/blog.ts). Admins write, publish, unpublish and delete posts and add their pictures;
 * visitors read only published posts whose date has come, and only those posts' pictures.
 */
export class BlogService {
  constructor(
    private readonly db: Pick<BlogDbService, 'inTransaction'>,
    private readonly storage: Pick<FileStorage, 'put' | 'get' | 'delete'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly random: (size: number) => Uint8Array = (size) => randomBytes(size),
    private readonly processImage: typeof processBlogImage = processBlogImage,
  ) {}

  // ----- Admin -----

  async list(actor: ProfileActor, query: AdminBlogQuery): Promise<AdminBlogListItem[]> {
    this.adminOnly(actor);
    return this.db.inTransaction(actor.agencyId, (unit) => unit.list(actor.agencyId, query));
  }

  async get(actor: ProfileActor, id: string): Promise<AdminBlogPost> {
    this.adminOnly(actor);
    return this.db.inTransaction(actor.agencyId, (unit) => this.find(unit, actor, id));
  }

  /** Saves a new draft. It has no pictures yet, so it cannot name a cover. */
  async create(
    actor: ProfileActor,
    input: BlogPostInput,
    correlationId: string,
  ): Promise<AdminBlogPost> {
    this.adminOnly(actor);
    if (input.coverImageId) throw new AppError(422, 'COVER_INVALID');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const now = this.now();
      const fields = this.fields(input, null);
      const candidates = input.slug ? [input.slug] : this.slugCandidates(input);
      for (const slug of candidates) {
        const id = await unit.insert(actor.agencyId, { ...fields, slug }, actor.accountId, now);
        if (id) {
          await unit.appendEvent(this.event(actor, id, 'blog.created', correlationId));
          return (await unit.one(actor.agencyId, id))!;
        }
      }
      throw new AppError(409, input.slug ? 'SLUG_TAKEN' : 'TRY_AGAIN');
    });
  }

  /**
   * Saves the admin's form. The slug stays fixed once the post has been published; the cover must be one of the
   * post's own pictures; pictures the post no longer uses (not the cover, not in either body) are deleted.
   */
  async update(
    actor: ProfileActor,
    id: string,
    input: BlogPostInput,
    correlationId: string,
  ): Promise<AdminBlogPost> {
    this.adminOnly(actor);
    const { post, removed } = await this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.find(unit, actor, id, true);
      if (input.coverImageId && !current.images.some((image) => image.id === input.coverImageId))
        throw new AppError(422, 'COVER_INVALID');
      const fields = this.fields(input, current);
      if (current.status === 'published') {
        const problems = publishProblems({ ...input, coverImageId: fields.coverImageId });
        if (problems.length > 0) throw new AppError(422, 'BLOG_NOT_READY', { problems });
      }
      const slug = await this.resolveSlug(unit, actor, current, input);
      try {
        await unit.update(actor.agencyId, id, { ...fields, slug }, actor.accountId, this.now());
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new AppError(409, 'SLUG_TAKEN');
        throw error;
      }
      const keep = new Set([...imageRefs(input.body.bn), ...imageRefs(input.body.en)]);
      if (fields.coverImageId) keep.add(fields.coverImageId);
      const removed = await unit.removeImagesExcept(actor.agencyId, id, [...keep]);
      await unit.appendEvent(this.event(actor, id, 'blog.updated', correlationId));
      return { post: (await unit.one(actor.agencyId, id))!, removed };
    });
    await this.deleteFiles(actor.agencyId, removed);
    return post;
  }

  /** Makes a post public (from its date). Needs a title and a body in one language, and a cover with alt text. */
  async publish(actor: ProfileActor, id: string, correlationId: string): Promise<AdminBlogPost> {
    this.adminOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const post = await this.find(unit, actor, id, true);
      const problems = publishProblems(post);
      if (problems.length > 0) throw new AppError(422, 'BLOG_NOT_READY', { problems });
      if (post.status === 'published') return post;
      const now = this.now();
      await unit.setStatus(actor.agencyId, id, {
        status: 'published',
        publishedAt: post.publishedAt ? new Date(post.publishedAt) : now,
        accountId: actor.accountId,
        now,
      });
      await unit.appendEvent(this.event(actor, id, 'blog.published', correlationId));
      return (await unit.one(actor.agencyId, id))!;
    });
  }

  /** Takes a post off the public site. Its address stays reserved for it. */
  async unpublish(actor: ProfileActor, id: string, correlationId: string): Promise<AdminBlogPost> {
    this.adminOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const post = await this.find(unit, actor, id, true);
      if (post.status === 'draft') return post;
      await unit.setStatus(actor.agencyId, id, {
        status: 'draft',
        publishedAt: post.publishedAt ? new Date(post.publishedAt) : null,
        accountId: actor.accountId,
        now: this.now(),
      });
      await unit.appendEvent(this.event(actor, id, 'blog.unpublished', correlationId));
      return (await unit.one(actor.agencyId, id))!;
    });
  }

  /** Deletes a post, its pictures' rows and then their files. */
  async remove(actor: ProfileActor, id: string, correlationId: string): Promise<void> {
    this.adminOnly(actor);
    const removed = await this.db.inTransaction(actor.agencyId, async (unit) => {
      await this.find(unit, actor, id, true);
      const images = await unit.delete(actor.agencyId, id);
      await unit.appendEvent(this.event(actor, id, 'blog.deleted', correlationId));
      return images;
    });
    await this.deleteFiles(actor.agencyId, removed);
  }

  /**
   * Adds a picture to a post (the cover or one for the text). The file is decoded and written again as WebP
   * (no metadata), stored, then recorded; a failed record deletes the file again.
   */
  async addImage(actor: ProfileActor, postId: string, bytes: Buffer): Promise<BlogImage> {
    this.adminOnly(actor);
    if (bytes.length === 0 || bytes.length > MAX_BLOG_IMAGE_BYTES)
      throw new AppError(413, 'PAYLOAD_TOO_LARGE');
    const image = await this.processImage(bytes);
    const id = this.newId();
    const key = this.key(actor.agencyId, id);
    await this.storage.put(key, image.bytes, 'image/webp');
    try {
      await this.db.inTransaction(actor.agencyId, async (unit) => {
        const post = await this.find(unit, actor, postId, true);
        if (post.images.length >= MAX_IMAGES_PER_POST) throw new AppError(409, 'BLOG_IMAGES_FULL');
        await unit.addImage(actor.agencyId, {
          id,
          postId,
          width: image.width,
          height: image.height,
          createdBy: actor.accountId,
        });
      });
    } catch (error) {
      await this.storage.delete(key).catch(() => undefined);
      throw error;
    }
    return { id, url: blogImageUrl(id), width: image.width, height: image.height };
  }

  /** A picture for the admin's editor and preview, whatever its post's state. */
  async adminImage(actor: ProfileActor, file: string): Promise<Buffer | null> {
    this.adminOnly(actor);
    const id = BLOG_IMAGE_FILE.exec(file)?.[1];
    if (!id) return null;
    const exists = await this.db.inTransaction(actor.agencyId, (unit) =>
      unit.imageExists(actor.agencyId, id),
    );
    return exists ? this.storage.get(this.key(actor.agencyId, id)) : null;
  }

  // ----- Public -----

  async publicList(agencyId: string, query: PublicBlogQuery): Promise<PublicBlogList> {
    const now = this.now();
    return this.db.inTransaction(agencyId, async (unit) => {
      const { posts, total } = await unit.publicList(agencyId, now, {
        category: query.category ?? null,
        limit: PUBLIC_PAGE_SIZE,
        offset: (query.page - 1) * PUBLIC_PAGE_SIZE,
      });
      const categories = await unit.publicCategories(agencyId, now);
      return { posts, total, page: query.page, pageSize: PUBLIC_PAGE_SIZE, categories };
    });
  }

  /** A public post with up to three related ones; null when a visitor may not read it. */
  async publicPost(agencyId: string, slug: string): Promise<PublicBlogPost | null> {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
    const now = this.now();
    return this.db.inTransaction(agencyId, async (unit) => {
      const found = await unit.publicBySlug(agencyId, now, slug);
      if (!found) return null;
      const related = await unit.related(
        agencyId,
        now,
        { id: found.id, category: found.card.category },
        RELATED,
      );
      return {
        ...found.card,
        body: found.body,
        updatedAt: found.updatedAt,
        images: found.images,
        related,
      };
    });
  }

  /** A picture of a public post; null for anything else (a draft's picture is never served here). */
  async publicImage(agencyId: string, file: string): Promise<Buffer | null> {
    const id = BLOG_IMAGE_FILE.exec(file)?.[1];
    if (!id) return null;
    const now = this.now();
    const visible = await this.db.inTransaction(agencyId, (unit) =>
      unit.imageIsPublic(agencyId, id, now),
    );
    return visible ? this.storage.get(this.key(agencyId, id)) : null;
  }

  // ----- Helpers -----

  private fields(
    input: BlogPostInput,
    current: AdminBlogPost | null,
  ): Omit<BlogPostFields, 'slug'> {
    // The same day as stored keeps the stored moment; a published post with the date cleared keeps its date.
    let publishedAt: Date | null = input.publishedOn ? dhakaDayStart(input.publishedOn) : null;
    if (current?.publishedAt) {
      const stored = new Date(current.publishedAt);
      if (!input.publishedOn && current.status === 'published') publishedAt = stored;
      else if (input.publishedOn && input.publishedOn === dhakaDay(stored)) publishedAt = stored;
    }
    return {
      titleBn: input.title.bn,
      titleEn: input.title.en,
      summaryBn: input.summary.bn,
      summaryEn: input.summary.en,
      bodyBn: input.body.bn,
      bodyEn: input.body.en,
      category: input.category,
      authorName: input.authorName,
      coverImageId: input.coverImageId,
      coverAltBn: input.coverAlt.bn,
      coverAltEn: input.coverAlt.en,
      publishedAt,
    };
  }

  /** The slug a save ends with: fixed once published, else the typed one (if free), else one made from the title. */
  private async resolveSlug(
    unit: BlogUnit,
    actor: ProfileActor,
    current: AdminBlogPost,
    input: BlogPostInput,
  ): Promise<string> {
    if (current.slugLocked) {
      if (input.slug && input.slug !== current.slug) throw new AppError(409, 'SLUG_LOCKED');
      return current.slug;
    }
    if (input.slug) {
      if (await unit.slugTaken(actor.agencyId, input.slug, current.id))
        throw new AppError(409, 'SLUG_TAKEN');
      return input.slug;
    }
    for (const slug of this.slugCandidates(input))
      if (slug === current.slug || !(await unit.slugTaken(actor.agencyId, slug, current.id)))
        return slug;
    throw new AppError(409, 'TRY_AGAIN');
  }

  /** From the English title (a taken one gets -2, -3...), else "post-" and a short random part. */
  private slugCandidates(input: BlogPostInput): string[] {
    const base = slugify(input.title.en ?? '');
    const candidates = base ? [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${base}-${n}`)] : [];
    for (let i = 0; i < 5; i++) candidates.push(`${base || 'post'}-${this.code()}`);
    return candidates;
  }

  private async find(unit: BlogUnit, actor: ProfileActor, id: string, lock = false) {
    const post = await unit.one(actor.agencyId, id, lock);
    if (!post) throw new AppError(404, 'BLOG_POST_NOT_FOUND');
    return post;
  }

  private async deleteFiles(agencyId: string, ids: string[]) {
    for (const id of ids) await this.storage.delete(this.key(agencyId, id)).catch(() => undefined);
  }

  private key(agencyId: string, imageId: string) {
    return `${agencyId}/blog/${blogImageFile(imageId)}`;
  }

  private code(): string {
    return Array.from(this.random(4), (byte) => ALPHABET[byte % ALPHABET.length]).join('');
  }

  private adminOnly(actor: ProfileActor) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private event(
    actor: ProfileActor,
    subjectId: string,
    type: WorkflowEvent['type'],
    correlationId: string,
  ): WorkflowEvent {
    return {
      id: this.newId(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      subjectId,
      type,
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
    };
  }
}
