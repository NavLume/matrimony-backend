-- Blog (1 December 2026, Shammo Bhai's request): articles the agency admin writes for the public site.
--
-- A post has a title, a short summary and a body in Bangla and/or English (at least one language), a fixed category,
-- a cover picture with alt text, an optional author name (the agency's name when empty) and a publish date. Bodies are
-- plain structured text (paragraphs, `## ` headings, `- ` lists, `> ` quotes and `![alt](image-id)` picture lines);
-- the site renders them as text, never as markup.
--
--   status 'draft'      only admins see it
--   status 'published'  public once published_at has come (a later date waits until then)
--
-- The page address (slug) is unique in the agency and fixed once the post has first been published
-- (first_published_at), so shared links keep working after an unpublish and a re-publish.
--
-- Pictures (the cover and the ones inside the text) are rows of blog_images; their files are WebP in storage under
-- <agency>/blog/blog-<id>.webp. A post's pictures go with it (ON DELETE CASCADE); the service deletes their files.
--
-- Not personal data: posts are agency writing, so the runtime role may delete a post and its pictures.

CREATE TABLE matrimony.blog_posts (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 80),
    title_bn text CHECK (title_bn IS NULL OR char_length(title_bn) BETWEEN 1 AND 160),
    title_en text CHECK (title_en IS NULL OR char_length(title_en) BETWEEN 1 AND 160),
    summary_bn text CHECK (summary_bn IS NULL OR char_length(summary_bn) BETWEEN 1 AND 200),
    summary_en text CHECK (summary_en IS NULL OR char_length(summary_en) BETWEEN 1 AND 200),
    body_bn text CHECK (body_bn IS NULL OR char_length(body_bn) BETWEEN 1 AND 40000),
    body_en text CHECK (body_en IS NULL OR char_length(body_en) BETWEEN 1 AND 40000),
    category text NOT NULL CHECK (category IN ('tips', 'family', 'wedding', 'success', 'news')),
    author_name text CHECK (author_name IS NULL OR char_length(author_name) BETWEEN 1 AND 80),
    cover_image_id uuid,
    cover_alt_bn text CHECK (cover_alt_bn IS NULL OR char_length(cover_alt_bn) BETWEEN 1 AND 200),
    cover_alt_en text CHECK (cover_alt_en IS NULL OR char_length(cover_alt_en) BETWEEN 1 AND 200),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    -- The date shown on the post; set at publishing when the admin left it empty.
    published_at timestamptz,
    -- The first time it was published; from then on the slug never changes.
    first_published_at timestamptz,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, id),
    UNIQUE (agency_id, slug),
    FOREIGN KEY (agency_id, created_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, updated_by) REFERENCES matrimony.accounts(agency_id, id),
    CHECK (title_bn IS NOT NULL OR title_en IS NOT NULL),
    -- A published post has a whole language version (title and body), a cover and a date.
    CONSTRAINT blog_posts_published_complete CHECK (
        status <> 'published'
        OR (cover_image_id IS NOT NULL AND published_at IS NOT NULL AND first_published_at IS NOT NULL
            AND ((title_bn IS NOT NULL AND body_bn IS NOT NULL) OR (title_en IS NOT NULL AND body_en IS NOT NULL))))
);

CREATE TABLE matrimony.blog_images (
    agency_id uuid NOT NULL,
    id uuid NOT NULL,
    post_id uuid NOT NULL,
    width integer NOT NULL CHECK (width > 0),
    height integer NOT NULL CHECK (height > 0),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, post_id) REFERENCES matrimony.blog_posts(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, created_by) REFERENCES matrimony.accounts(agency_id, id)
);

-- The cover is one of the post's own pictures.
ALTER TABLE matrimony.blog_posts
    ADD CONSTRAINT blog_posts_cover FOREIGN KEY (agency_id, cover_image_id)
        REFERENCES matrimony.blog_images(agency_id, id) DEFERRABLE INITIALLY DEFERRED;

-- The public list (newest published first, optionally one category) and the admin's list.
CREATE INDEX blog_posts_public ON matrimony.blog_posts (agency_id, status, published_at DESC, id);
CREATE INDEX blog_posts_recent ON matrimony.blog_posts (agency_id, updated_at DESC, id);
CREATE INDEX blog_images_post ON matrimony.blog_images (agency_id, post_id);

ALTER TABLE matrimony.blog_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.blog_posts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.blog_posts
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());

ALTER TABLE matrimony.blog_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.blog_images FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.blog_images
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT, DELETE ON matrimony.blog_posts TO matrimony_runtime;
GRANT UPDATE (slug, title_bn, title_en, summary_bn, summary_en, body_bn, body_en, category, author_name,
              cover_image_id, cover_alt_bn, cover_alt_en, status, published_at, first_published_at,
              updated_by, updated_at)
    ON matrimony.blog_posts TO matrimony_runtime;
GRANT SELECT, INSERT, DELETE ON matrimony.blog_images TO matrimony_runtime;
