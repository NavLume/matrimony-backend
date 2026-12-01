import type { Transaction } from '../../config/database.js';
import {
  blogImageUrl,
  dhakaDay,
  type AdminBlogListItem,
  type AdminBlogPost,
  type AdminBlogQuery,
  type BlogCategory,
  type BlogImage,
  type PublicBlogCard,
} from '../../../bo/blog.js';

type Row = Record<string, unknown>;

/** The fields the admin's form writes (the status and dates are changed by publishing only). */
export interface BlogPostFields {
  slug: string;
  titleBn: string | null;
  titleEn: string | null;
  summaryBn: string | null;
  summaryEn: string | null;
  bodyBn: string | null;
  bodyEn: string | null;
  category: BlogCategory;
  authorName: string | null;
  coverImageId: string | null;
  coverAltBn: string | null;
  coverAltEn: string | null;
  publishedAt: Date | null;
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);
const text = (value: unknown) => (typeof value === 'string' ? value : null);

/** Words to minutes, at about 200 a minute; 0 when there is no body in that language. */
const minutes = (words: unknown) => {
  const count = Number(words ?? 0);
  return count > 0 ? Math.max(1, Math.round(count / 200)) : 0;
};

const WORDS = (column: string) =>
  `coalesce(array_length(regexp_split_to_array(btrim(${column}), '\\s+'), 1), 0)`;

const CARD_COLUMNS = `p.id, p.slug, p.title_bn, p.title_en, p.summary_bn, p.summary_en, p.category, p.author_name,
       p.published_at, p.cover_alt_bn, p.cover_alt_en, p.cover_image_id, i.width AS cover_width, i.height AS cover_height,
       ${WORDS('p.body_bn')} AS words_bn, ${WORDS('p.body_en')} AS words_en`;

const CARD_FROM = `FROM matrimony.blog_posts p
  JOIN matrimony.blog_images i ON i.agency_id = p.agency_id AND i.id = p.cover_image_id`;

/** Published and its date has come: the only posts a visitor may ever read. */
const PUBLIC = `p.agency_id = $1 AND p.status = 'published' AND p.published_at <= $2`;

const toCard = (row: Row): PublicBlogCard => ({
  slug: row.slug as string,
  title: { bn: text(row.title_bn), en: text(row.title_en) },
  summary: { bn: text(row.summary_bn), en: text(row.summary_en) },
  category: row.category as BlogCategory,
  authorName: text(row.author_name),
  publishedAt: iso(row.published_at)!,
  cover: {
    url: blogImageUrl(row.cover_image_id as string),
    width: row.cover_width as number,
    height: row.cover_height as number,
    alt: { bn: text(row.cover_alt_bn), en: text(row.cover_alt_en) },
  },
  readingMinutes: { bn: minutes(row.words_bn), en: minutes(row.words_en) },
});

const toImage = (row: Row): BlogImage => ({
  id: row.id as string,
  url: blogImageUrl(row.id as string),
  width: row.width as number,
  height: row.height as number,
});

/** The agency's blog posts and their pictures. Every query names the agency as well as relying on RLS. */
export class BlogRepository {
  async list(
    tx: Transaction,
    agencyId: string,
    query: AdminBlogQuery,
  ): Promise<AdminBlogListItem[]> {
    const like = query.q ? `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const result = await tx.query(
      `SELECT id, slug, title_bn, title_en, category, status, published_at, updated_at, cover_image_id
         FROM matrimony.blog_posts
        WHERE agency_id = $1
          AND ($2::text IS NULL OR status = $2)
          AND ($3::text IS NULL OR title_bn ILIKE $3 OR title_en ILIKE $3 OR slug ILIKE $3)
        ORDER BY updated_at DESC, id
        LIMIT 500`,
      [agencyId, query.status ?? null, like],
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      slug: row.slug as string,
      title: { bn: text(row.title_bn), en: text(row.title_en) },
      category: row.category as BlogCategory,
      status: row.status as 'draft' | 'published',
      publishedAt: iso(row.published_at),
      updatedAt: iso(row.updated_at)!,
      coverImageId: text(row.cover_image_id),
    }));
  }

  /** One post with its pictures; `lock` holds the row for the rest of the transaction. */
  async one(
    tx: Transaction,
    agencyId: string,
    id: string,
    lock = false,
  ): Promise<AdminBlogPost | null> {
    const result = await tx.query(
      `SELECT * FROM matrimony.blog_posts WHERE agency_id = $1 AND id = $2${lock ? ' FOR UPDATE' : ''}`,
      [agencyId, id],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    const images = await this.images(tx, agencyId, id);
    const publishedAt = row.published_at instanceof Date ? row.published_at : null;
    return {
      id: row.id as string,
      slug: row.slug as string,
      slugLocked: row.first_published_at instanceof Date,
      title: { bn: text(row.title_bn), en: text(row.title_en) },
      summary: { bn: text(row.summary_bn), en: text(row.summary_en) },
      body: { bn: text(row.body_bn), en: text(row.body_en) },
      category: row.category as BlogCategory,
      authorName: text(row.author_name),
      coverImageId: text(row.cover_image_id),
      coverAlt: { bn: text(row.cover_alt_bn), en: text(row.cover_alt_en) },
      status: row.status as 'draft' | 'published',
      publishedOn: publishedAt ? dhakaDay(publishedAt) : null,
      publishedAt: publishedAt?.toISOString() ?? null,
      createdAt: iso(row.created_at)!,
      updatedAt: iso(row.updated_at)!,
      updatedBy: row.updated_by as string,
      images,
    };
  }

  async images(tx: Transaction, agencyId: string, postId: string): Promise<BlogImage[]> {
    const result = await tx.query(
      `SELECT id, width, height FROM matrimony.blog_images
        WHERE agency_id = $1 AND post_id = $2 ORDER BY created_at, id`,
      [agencyId, postId],
    );
    return (result.rows as Row[]).map(toImage);
  }

  async slugTaken(tx: Transaction, agencyId: string, slug: string, exceptId: string | null) {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.blog_posts WHERE agency_id = $1 AND slug = $2 AND ($3::uuid IS NULL OR id <> $3)`,
      [agencyId, slug, exceptId],
    );
    return result.rows.length > 0;
  }

  /** Stores a new draft; null when the slug is taken (the caller tries another). */
  async insert(
    tx: Transaction,
    agencyId: string,
    fields: BlogPostFields,
    accountId: string,
    now: Date,
  ): Promise<string | null> {
    const result = await tx.query(
      `INSERT INTO matrimony.blog_posts (agency_id, slug, title_bn, title_en, summary_bn, summary_en, body_bn, body_en,
              category, author_name, cover_alt_bn, cover_alt_en, published_at, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $15, $15)
       ON CONFLICT (agency_id, slug) DO NOTHING
       RETURNING id`,
      [
        agencyId,
        fields.slug,
        fields.titleBn,
        fields.titleEn,
        fields.summaryBn,
        fields.summaryEn,
        fields.bodyBn,
        fields.bodyEn,
        fields.category,
        fields.authorName,
        fields.coverAltBn,
        fields.coverAltEn,
        fields.publishedAt,
        accountId,
        now,
      ],
    );
    return text((result.rows[0] as Row | undefined)?.id);
  }

  async update(
    tx: Transaction,
    agencyId: string,
    id: string,
    fields: BlogPostFields,
    accountId: string,
    now: Date,
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.blog_posts
          SET slug = $3, title_bn = $4, title_en = $5, summary_bn = $6, summary_en = $7, body_bn = $8, body_en = $9,
              category = $10, author_name = $11, cover_image_id = $12, cover_alt_bn = $13, cover_alt_en = $14,
              published_at = $15, updated_by = $16, updated_at = $17
        WHERE agency_id = $1 AND id = $2`,
      [
        agencyId,
        id,
        fields.slug,
        fields.titleBn,
        fields.titleEn,
        fields.summaryBn,
        fields.summaryEn,
        fields.bodyBn,
        fields.bodyEn,
        fields.category,
        fields.authorName,
        fields.coverImageId,
        fields.coverAltBn,
        fields.coverAltEn,
        fields.publishedAt,
        accountId,
        now,
      ],
    );
  }

  async setStatus(
    tx: Transaction,
    agencyId: string,
    id: string,
    change: {
      status: 'draft' | 'published';
      publishedAt: Date | null;
      accountId: string;
      now: Date;
    },
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.blog_posts
          SET status = $3, published_at = $4,
              first_published_at = CASE WHEN $3 = 'published' THEN coalesce(first_published_at, $6) ELSE first_published_at END,
              updated_by = $5, updated_at = $6
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, id, change.status, change.publishedAt, change.accountId, change.now],
    );
  }

  /** Deletes a post and its pictures' rows; returns the pictures' ids so their files can be deleted. */
  async delete(tx: Transaction, agencyId: string, id: string): Promise<string[]> {
    const images = await this.images(tx, agencyId, id);
    await tx.query(`DELETE FROM matrimony.blog_posts WHERE agency_id = $1 AND id = $2`, [
      agencyId,
      id,
    ]);
    return images.map((image) => image.id);
  }

  async addImage(
    tx: Transaction,
    agencyId: string,
    image: { id: string; postId: string; width: number; height: number; createdBy: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO matrimony.blog_images (agency_id, id, post_id, width, height, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [agencyId, image.id, image.postId, image.width, image.height, image.createdBy],
    );
  }

  /** Removes the post's pictures not in `keep`; returns their ids. */
  async removeImagesExcept(
    tx: Transaction,
    agencyId: string,
    postId: string,
    keep: string[],
  ): Promise<string[]> {
    const result = await tx.query(
      `DELETE FROM matrimony.blog_images
        WHERE agency_id = $1 AND post_id = $2 AND NOT (id = ANY($3::uuid[]))
        RETURNING id`,
      [agencyId, postId, keep],
    );
    return (result.rows as Row[]).map((row) => row.id as string);
  }

  /** Whether a picture belongs to a post of the agency (for the admin, whatever the post's state). */
  async imageExists(tx: Transaction, agencyId: string, imageId: string): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.blog_images WHERE agency_id = $1 AND id = $2`,
      [agencyId, imageId],
    );
    return result.rows.length > 0;
  }

  /** Whether a picture belongs to a post a visitor may read. */
  async imageIsPublic(
    tx: Transaction,
    agencyId: string,
    imageId: string,
    now: Date,
  ): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.blog_images i
         JOIN matrimony.blog_posts p ON p.agency_id = i.agency_id AND p.id = i.post_id
        WHERE ${PUBLIC} AND i.id = $3`,
      [agencyId, now, imageId],
    );
    return result.rows.length > 0;
  }

  async publicList(
    tx: Transaction,
    agencyId: string,
    now: Date,
    query: { category: BlogCategory | null; limit: number; offset: number },
  ): Promise<{ posts: PublicBlogCard[]; total: number }> {
    const where = `${PUBLIC} AND ($3::text IS NULL OR p.category = $3)`;
    // One connection runs one query at a time, so these two go one after the other.
    const rows = await tx.query(
      `SELECT ${CARD_COLUMNS} ${CARD_FROM} WHERE ${where}
        ORDER BY p.published_at DESC, p.id LIMIT $4 OFFSET $5`,
      [agencyId, now, query.category, query.limit, query.offset],
    );
    const count = await tx.query(
      `SELECT count(*)::int AS total FROM matrimony.blog_posts p WHERE ${where}`,
      [agencyId, now, query.category],
    );
    return {
      posts: (rows.rows as Row[]).map(toCard),
      total: (count.rows[0] as Row).total as number,
    };
  }

  async publicCategories(
    tx: Transaction,
    agencyId: string,
    now: Date,
  ): Promise<{ category: BlogCategory; count: number }[]> {
    const result = await tx.query(
      `SELECT p.category, count(*)::int AS count FROM matrimony.blog_posts p WHERE ${PUBLIC}
        GROUP BY p.category ORDER BY count DESC, p.category`,
      [agencyId, now],
    );
    return (result.rows as Row[]).map((row) => ({
      category: row.category as BlogCategory,
      count: row.count as number,
    }));
  }

  /** A public post by its address, with its body and pictures; null when there is none a visitor may read. */
  async publicBySlug(tx: Transaction, agencyId: string, now: Date, slug: string) {
    const result = await tx.query(
      `SELECT ${CARD_COLUMNS}, p.body_bn, p.body_en, p.updated_at ${CARD_FROM} WHERE ${PUBLIC} AND p.slug = $3`,
      [agencyId, now, slug],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      card: toCard(row),
      body: { bn: text(row.body_bn), en: text(row.body_en) },
      updatedAt: iso(row.updated_at)!,
      images: await this.images(tx, agencyId, row.id as string),
    };
  }

  /** Up to `limit` other public posts: the same category first, then the newest. */
  async related(
    tx: Transaction,
    agencyId: string,
    now: Date,
    post: { id: string; category: BlogCategory },
    limit: number,
  ): Promise<PublicBlogCard[]> {
    const result = await tx.query(
      `SELECT ${CARD_COLUMNS} ${CARD_FROM} WHERE ${PUBLIC} AND p.id <> $3
        ORDER BY (p.category = $4) DESC, p.published_at DESC, p.id LIMIT $5`,
      [agencyId, now, post.id, post.category, limit],
    );
    return (result.rows as Row[]).map(toCard);
  }
}
