import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { PasswordHasher } from '../../src/security/password-hasher.js';
import { firstAdmin, split } from '../../scripts/test-agency.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('the test agency keeps every person, the new one only the site', async (t) => {
  await migrate(databaseUrl, false);
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  t.after(() => pool.end());
  const tag = randomUUID().slice(0, 8);
  const [old, writer, topic, post, image] = Array.from({ length: 5 }, () => randomUUID());
  const live = `live-${tag}.example`;
  const code = tag.toUpperCase();
  const run = (sql: string, params: unknown[]) => pool.query(sql, params);
  await run(
    `INSERT INTO matrimony.agencies (id, slug, hostname, name, app_code, public_config)
     VALUES ($1, $2, $3, 'Agency', $4, $5)`,
    [
      old,
      `live-${tag}`,
      live,
      code,
      JSON.stringify({ logo: '/api/v1/public/branding/logo-a.webp', name: 'Shown name' }),
    ],
  );
  await run(
    `INSERT INTO matrimony.accounts (agency_id, id, role, display_name, email, auth_issuer, auth_subject, status)
     VALUES ($1, $2::uuid, 'admin', 'Tester', 'tester@example.com', 'local', ($2::uuid)::text, 'active')`,
    [old, writer],
  );
  await run(
    `INSERT INTO matrimony.faq_topics (agency_id, id, position, icon, title) VALUES ($1, $2, 1, 'help', '{"en":"T"}')`,
    [old, topic],
  );
  await run(
    `INSERT INTO matrimony.faq_items (agency_id, topic_id, position, question, answer)
     VALUES ($1, $2, 1, '{"en":"Q"}', '{"en":"A"}')`,
    [old, topic],
  );
  await run(
    `INSERT INTO matrimony.blog_posts (agency_id, id, slug, title_en, category, created_by, updated_by)
     VALUES ($1, $2, 'one', 'One', 'tips', $3, $3)`,
    [old, post, writer],
  );
  await run(
    `INSERT INTO matrimony.blog_images (agency_id, id, post_id, width, height, created_by)
     VALUES ($1, $2, $3, 1, 1, $4)`,
    [old, image, post, writer],
  );
  await run(
    `INSERT INTO matrimony.success_stories (agency_id, names, source, created_by)
     VALUES ($1, '{"en":"A and B"}', 'manual', $2)`,
    [old, writer],
  );

  const files = new Map<string, Buffer>([
    [`${old}/branding/logo-a.webp`, Buffer.from('logo')],
    [`${old}/blog/blog-${image}.webp`, Buffer.from('cover')],
  ]);
  const storage = {
    get: async (key: string) => files.get(key) ?? null,
    put: async (key: string, data: Buffer) => void files.set(key, data),
    delete: async (key: string) => void files.delete(key),
  };
  const agency = async (id: string) =>
    (await run('SELECT * FROM matrimony.agencies WHERE id = $1', [id])).rows[0];
  const count = async (table: string, id: string) =>
    (await run(`SELECT count(*)::int AS n FROM matrimony.${table} WHERE agency_id = $1`, [id]))
      .rows[0].n;

  // Another address than the one it has: nothing is changed and no copied file is left.
  await assert.rejects(split(pool, storage, { from: old!, live: 'x.example', test: 'y.example' }));
  // The live address given to the test site as well.
  await assert.rejects(split(pool, storage, { from: old!, live, test: live }));
  assert.equal((await agency(old!)).is_test, false);

  const test = `test-${tag}.example`;
  const done = await split(pool, storage, { from: old!, live, test });
  const [before, after] = [await agency(old!), await agency(done.id)];
  assert.deepEqual([before.hostname, before.is_test, before.app_code], [test, true, `${code}TEST`]);
  assert.deepEqual([after.hostname, after.is_test, after.app_code], [live, false, code]);
  assert.deepEqual(after.public_config, before.public_config);
  for (const table of ['faq_topics', 'faq_items', 'blog_posts', 'blog_images', 'success_stories'])
    assert.deepEqual([await count(table, old!), await count(table, done.id)], [1, 1], table);
  assert.equal(files.get(`${done.id}/branding/logo-a.webp`)?.toString(), 'logo');
  assert.equal(files.get(`${done.id}/blog/blog-${image}.webp`)?.toString(), 'cover');
  assert.equal(files.size, 4);

  // Nobody came along: the only account is the switched-off one that the content belongs to.
  const people = async () =>
    (
      await run('SELECT email, role, status FROM matrimony.accounts WHERE agency_id = $1', [
        done.id,
      ])
    ).rows;
  assert.deepEqual(await people(), [
    { email: 'first-admin@setup.invalid', role: 'admin', status: 'disabled' },
  ]);
  await assert.rejects(
    split(pool, storage, { from: old!, live: test, test: 'z.example' }),
    /already/,
  );

  const passwordHash = await new PasswordHasher().hash('a long strong password');
  // The same address may be used in both agencies; the first administrator is made only once.
  const person = { email: 'tester@example.com', name: 'First', passwordHash };
  await firstAdmin(pool, done.id, person);
  assert.deepEqual(await people(), [
    { email: 'tester@example.com', role: 'admin', status: 'active' },
  ]);
  await assert.rejects(firstAdmin(pool, done.id, person), /already/);
});
