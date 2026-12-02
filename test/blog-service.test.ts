import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blogPostInputSchema,
  dhakaDay,
  imageRefs,
  publishProblems,
  readingMinutes,
  slugify,
  type AdminBlogPost,
  type BlogImage,
} from '../src/bo/blog.js';
import type { WorkflowEvent } from '../src/bo/event.js';
import type { BlogUnit } from '../src/db/service/blog-db-service.js';
import type { BlogPostFields } from '../src/db/raw/repository/blog-repository.js';
import { AppError } from '../src/exception/app-error.js';
import { BlogService } from '../src/service/blog-service.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const admin = { agencyId: AGENCY, accountId: ADMIN, role: 'admin' as const };
const NOW = new Date('2026-12-01T06:00:00Z');

void test('a slug is made from Latin letters; a Bangla title gives none', () => {
  assert.equal(
    slugify('Ten Questions Before the First Meeting!'),
    'ten-questions-before-the-first-meeting',
  );
  assert.equal(slugify('বিয়ের আগে'), '');
});

void test('picture lines are found in a body, and reading time ignores them', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const captioned = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const gallery = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  assert.deepEqual(imageRefs(`Hello\n\n![A family at home](${id})\n\n![again](${id})`), [id]);
  assert.deepEqual(imageRefs(`  ![A family](${captioned} "At home")  `), [captioned]);
  assert.deepEqual(
    imageRefs(`![A family](${captioned} "At home")\r\n![A garden](${gallery})\r\n![Again](${captioned})`),
    [captioned, gallery],
  );
  assert.deepEqual(
    imageRefs(`Before ![A family](${id}) and ![A garden](${captioned} "At home") after.`),
    [id, captioned],
  );
  assert.deepEqual(imageRefs('![no id](not-a-uuid)'), []);
  assert.equal(readingMinutes(null), 0);
  assert.equal(readingMinutes('word '.repeat(50)), 1);
  assert.equal(readingMinutes('word '.repeat(1000)), 5);
});

void test('a post needs a title in at least one language to be saved', () => {
  assert.throws(() => blogPostInputSchema.parse({ category: 'tips' }));
  const parsed = blogPostInputSchema.parse({
    category: 'tips',
    title: { bn: ' বিয়ের প্রস্তুতি ', en: '' },
  });
  assert.deepEqual(parsed.title, { bn: 'বিয়ের প্রস্তুতি', en: null });
  assert.equal(parsed.slug, null);
  assert.throws(() =>
    blogPostInputSchema.parse({ category: 'tips', title: { en: 'x' }, slug: 'Not OK!' }),
  );
  assert.throws(() => blogPostInputSchema.parse({ category: 'other', title: { en: 'x' } }));
});

void test('publishing needs a title and a body in the same language, a cover and its alt text', () => {
  const none = { bn: null, en: null };
  assert.deepEqual(
    publishProblems({
      title: { bn: 'শিরোনাম', en: null },
      body: { bn: null, en: 'Body' },
      coverImageId: null,
      coverAlt: none,
    }),
    ['TITLE_AND_BODY_REQUIRED', 'COVER_REQUIRED'],
  );
  assert.deepEqual(
    publishProblems({
      title: { bn: null, en: 'T' },
      body: { bn: null, en: 'B' },
      coverImageId: 'x',
      coverAlt: none,
    }),
    ['COVER_ALT_REQUIRED'],
  );
  assert.deepEqual(
    publishProblems({
      title: { bn: 'শ', en: null },
      body: { bn: 'ব', en: null },
      coverImageId: 'x',
      coverAlt: { bn: 'ছবি', en: null },
    }),
    [],
  );
});

interface StoredPost extends AdminBlogPost {
  firstPublishedAt: string | null;
}

function setup() {
  const posts: StoredPost[] = [];
  const events: WorkflowEvent[] = [];
  const files = new Map<string, Buffer>();
  let ids = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
  const isPublic = (p: StoredPost, now: Date) =>
    p.status === 'published' && p.publishedAt !== null && new Date(p.publishedAt) <= now;
  const apply = (post: StoredPost, f: BlogPostFields) => {
    Object.assign(post, {
      slug: f.slug,
      title: { bn: f.titleBn, en: f.titleEn },
      summary: { bn: f.summaryBn, en: f.summaryEn },
      body: { bn: f.bodyBn, en: f.bodyEn },
      category: f.category,
      authorName: f.authorName,
      coverImageId: f.coverImageId,
      coverAlt: { bn: f.coverAltBn, en: f.coverAltEn },
      publishedAt: f.publishedAt?.toISOString() ?? null,
      publishedOn: f.publishedAt ? dhakaDay(f.publishedAt) : null,
    });
  };
  const card = (p: StoredPost) => ({ slug: p.slug, category: p.category }) as never;
  const unit = {
    one: async (_a: string, id: string) => {
      const post = posts.find((p) => p.id === id);
      return post
        ? { ...post, slugLocked: post.firstPublishedAt !== null, images: [...post.images] }
        : null;
    },
    slugTaken: async (_a: string, slug: string, except: string | null) =>
      posts.some((p) => p.slug === slug && p.id !== except),
    insert: async (_a: string, f: BlogPostFields) => {
      if (posts.some((p) => p.slug === f.slug)) return null;
      const post = {
        id: nextId(),
        status: 'draft',
        images: [] as BlogImage[],
        firstPublishedAt: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        updatedBy: ADMIN,
      } as unknown as StoredPost;
      apply(post, f);
      posts.push(post);
      return post.id;
    },
    update: async (_a: string, id: string, f: BlogPostFields) =>
      apply(
        posts.find((p) => p.id === id)!,
        f,
      ),
    setStatus: async (
      _a: string,
      id: string,
      change: { status: 'draft' | 'published'; publishedAt: Date | null; now: Date },
    ) => {
      const post = posts.find((p) => p.id === id)!;
      post.status = change.status;
      post.publishedAt = change.publishedAt?.toISOString() ?? null;
      if (change.status === 'published') post.firstPublishedAt ??= change.now.toISOString();
    },
    delete: async (_a: string, id: string) => {
      const index = posts.findIndex((p) => p.id === id);
      const [post] = posts.splice(index, 1);
      return post!.images.map((image) => image.id);
    },
    addImage: async (
      _a: string,
      image: { id: string; postId: string; width: number; height: number },
    ) => {
      posts.find((p) => p.id === image.postId)!.images.push({ ...image, url: '' });
    },
    removeImagesExcept: async (_a: string, postId: string, keep: string[]) => {
      const post = posts.find((p) => p.id === postId)!;
      const removed = post.images
        .filter((image) => !keep.includes(image.id))
        .map((image) => image.id);
      post.images = post.images.filter((image) => keep.includes(image.id));
      return removed;
    },
    imageExists: async (_a: string, id: string) =>
      posts.some((p) => p.images.some((i) => i.id === id)),
    imageIsPublic: async (_a: string, id: string, now: Date) =>
      posts.some((p) => isPublic(p, now) && p.images.some((i) => i.id === id)),
    publicBySlug: async (_a: string, now: Date, slug: string) => {
      const post = posts.find((p) => p.slug === slug && isPublic(p, now));
      return post
        ? {
            id: post.id,
            card: card(post),
            body: post.body,
            updatedAt: post.updatedAt,
            images: post.images,
          }
        : null;
    },
    related: async () => [],
    appendEvent: async (event: WorkflowEvent) => void events.push(event),
  } as unknown as BlogUnit;
  let clock = NOW;
  const service = new BlogService(
    { inTransaction: async (_a, work) => work(unit) },
    {
      put: async (key: string, bytes: Buffer) => void files.set(key, bytes),
      get: async (key: string) => files.get(key) ?? null,
      delete: async (key: string) => void files.delete(key),
    },
    () => clock,
    nextId,
    () => new Uint8Array([0, 1, 2, 3]),
    async (input) => ({ bytes: input, width: 1200, height: 800 }),
  );
  return { service, posts, events, files, setClock: (date: Date) => (clock = date) };
}

const input = (value: Record<string, unknown>) =>
  blogPostInputSchema.parse({ category: 'tips', ...value });

async function expectCode(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

void test('only an admin may write or read the editor', async () => {
  const { service } = setup();
  const agent = { ...admin, role: 'agent' as const };
  await expectCode(service.list(agent, {}), 403, 'ROLE_FORBIDDEN');
  await expectCode(
    service.create(agent, input({ title: { en: 'A' } }), 'c'),
    403,
    'ROLE_FORBIDDEN',
  );
});

void test('the slug comes from the English title, stays unique, and a Bangla-only post gets post-xxxx', async () => {
  const { service, events } = setup();
  const first = await service.create(admin, input({ title: { en: 'First Meeting Tips' } }), 'c');
  const second = await service.create(admin, input({ title: { en: 'First Meeting Tips' } }), 'c');
  const bangla = await service.create(admin, input({ title: { bn: 'প্রথম দেখা' } }), 'c');
  assert.equal(first.slug, 'first-meeting-tips');
  assert.equal(second.slug, 'first-meeting-tips-2');
  assert.equal(bangla.slug, 'post-abcd');
  assert.deepEqual(
    events.map((e) => e.type),
    ['blog.created', 'blog.created', 'blog.created'],
  );
  await expectCode(
    service.create(admin, input({ title: { en: 'Other' }, slug: 'first-meeting-tips' }), 'c'),
    409,
    'SLUG_TAKEN',
  );
  await expectCode(
    service.update(
      admin,
      second.id,
      input({ title: { en: 'X' }, slug: 'first-meeting-tips' }),
      'c',
    ),
    409,
    'SLUG_TAKEN',
  );
});

async function readyPost(service: BlogService, title = 'Ready Post') {
  const post = await service.create(
    admin,
    input({ title: { en: title }, body: { en: 'Some words.' } }),
    'c',
  );
  const cover = await service.addImage(admin, post.id, Buffer.from('img'));
  return service.update(
    admin,
    post.id,
    input({
      title: { en: title },
      body: { en: 'Some words.' },
      slug: post.slug,
      coverImageId: cover.id,
      coverAlt: { en: 'A cover' },
    }),
    'c',
  );
}

void test('publishing is refused without a whole language and a cover, and then the slug is fixed', async () => {
  const { service, events } = setup();
  const bare = await service.create(
    admin,
    input({ title: { bn: 'শিরোনাম' }, body: { en: 'Body' } }),
    'c',
  );
  await assert.rejects(service.publish(admin, bare.id, 'c'), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'BLOG_NOT_READY');
    assert.deepEqual(error.details, { problems: ['TITLE_AND_BODY_REQUIRED', 'COVER_REQUIRED'] });
    return true;
  });
  const ready = await readyPost(service);
  const published = await service.publish(admin, ready.id, 'c');
  assert.equal(published.status, 'published');
  assert.equal(published.publishedAt, NOW.toISOString());
  assert.equal(published.slugLocked, true);
  assert.ok(events.some((e) => e.type === 'blog.published'));
  await expectCode(
    service.update(
      admin,
      ready.id,
      input({
        title: { en: 'Ready Post' },
        body: { en: 'x' },
        slug: 'new-address',
        coverImageId: ready.coverImageId,
        coverAlt: { en: 'A' },
      }),
      'c',
    ),
    409,
    'SLUG_LOCKED',
  );
  // Unpublished and published again: the same address.
  await service.unpublish(admin, ready.id, 'c');
  const again = await service.update(
    admin,
    ready.id,
    input({
      title: { en: 'Renamed' },
      body: { en: 'x' },
      coverImageId: ready.coverImageId,
      coverAlt: { en: 'A' },
    }),
    'c',
  );
  assert.equal(again.slug, 'ready-post');
});

void test('a published post cannot lose its cover or its only body by a save', async () => {
  const { service } = setup();
  const ready = await readyPost(service);
  await service.publish(admin, ready.id, 'c');
  await expectCode(
    service.update(
      admin,
      ready.id,
      input({ title: { en: 'Ready Post' }, body: { en: 'x' }, slug: ready.slug }),
      'c',
    ),
    422,
    'BLOG_NOT_READY',
  );
});

void test('a draft, an unpublished post and a future date are never public, nor are their pictures', async () => {
  const { service, setClock } = setup();
  const ready = await readyPost(service);
  const file = `blog-${ready.coverImageId}.webp`;
  assert.equal(await service.publicPost(AGENCY, ready.slug), null);
  assert.equal(await service.publicImage(AGENCY, file), null);
  assert.ok(await service.adminImage(admin, file));

  await service.publish(admin, ready.id, 'c');
  assert.equal((await service.publicPost(AGENCY, ready.slug))?.slug, ready.slug);
  assert.ok(await service.publicImage(AGENCY, file));

  await service.unpublish(admin, ready.id, 'c');
  assert.equal(await service.publicPost(AGENCY, ready.slug), null);
  assert.equal(await service.publicImage(AGENCY, file), null);

  // A date in the future waits until that day (Bangladesh time).
  const later = await readyPost(service, 'Later Post');
  await service.update(
    admin,
    later.id,
    input({
      title: { en: 'Later Post' },
      body: { en: 'x' },
      slug: later.slug,
      coverImageId: later.coverImageId,
      coverAlt: { en: 'A' },
      publishedOn: '2026-12-05',
    }),
    'c',
  );
  await service.publish(admin, later.id, 'c');
  assert.equal(await service.publicPost(AGENCY, later.slug), null);
  setClock(new Date('2026-12-04T18:00:00Z'));
  assert.equal((await service.publicPost(AGENCY, later.slug))?.slug, later.slug);
  assert.equal(await service.publicPost(AGENCY, '../etc'), null);
});

void test("the cover must be one of the post's pictures, and unused pictures are deleted on save", async () => {
  const { service, files } = setup();
  const post = await service.create(admin, input({ title: { en: 'Pictures' } }), 'c');
  await expectCode(
    service.create(
      admin,
      input({ title: { en: 'X' }, coverImageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      'c',
    ),
    422,
    'COVER_INVALID',
  );
  const a = await service.addImage(admin, post.id, Buffer.from('a'));
  const b = await service.addImage(admin, post.id, Buffer.from('b'));
  const c = await service.addImage(admin, post.id, Buffer.from('c'));
  assert.equal(files.size, 3);
  await expectCode(
    service.update(
      admin,
      post.id,
      input({ title: { en: 'Pictures' }, coverImageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      'c',
    ),
    422,
    'COVER_INVALID',
  );
  const saved = await service.update(
    admin,
    post.id,
    input({
      title: { en: 'Pictures' },
      coverImageId: a.id,
      body: { bn: `লেখার মাঝে ![ছবি](${b.id} "বাড়িতে") রাখা আছে।` },
    }),
    'c',
  );
  assert.deepEqual(
    saved.images.map((i) => i.id),
    [a.id, b.id],
  );
  assert.equal(files.has(`${AGENCY}/blog/blog-${c.id}.webp`), false);
  await service.remove(admin, post.id, 'c');
  assert.equal(files.size, 0);
});
