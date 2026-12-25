import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import { blogImageFile } from '../src/bo/blog.js';
import { emailSchema, newPasswordSchema, passwordMatchesEmail } from '../src/bo/credentials.js';
import { loadConfig } from '../src/config/env.js';
import { databaseSsl } from '../src/db/config/tls.js';
import { PasswordHasher } from '../src/security/password-hasher.js';
import { createFileStorage } from '../src/storage/config/storage.js';
import type { FileStorage } from '../src/storage/service/file-storage.js';
import { readHidden } from './read-hidden.js';

// Splits the agency everything was tested in from the one that goes live (owner, 25 December 2026). No person, payment
// or enquiry is moved: the old agency keeps its id and every row and only takes the test address and the test mark. A
// new, empty agency takes the live address, the app code and a copy of the site's own content.
//
//   npm run agency:test -- plan  --live msbdmatrimony.com                                     (changes nothing)
//   npm run agency:test -- split --live msbdmatrimony.com --test test.msbdmatrimony.com
//   npm run agency:test -- first-admin --live msbdmatrimony.com --email <email> --name "<name>"
//
// Back up the database first. `split` prints the TENANT_HOSTS line to put in the backend's settings; until the backend
// is restarted with it, neither site opens. `first-admin` comes after that restart, and asks for the password.
//
// The new agency's content needs somebody who wrote it, so `split` makes a switched-off administrator without a
// password; `first-admin` turns that same account into the first real one.

const PLACEHOLDER = 'first-admin@setup.invalid';

/** The site's own content, in the order the rows depend on each other. Everything else stays behind. */
const CONTENT = [
  { table: 'faq_topics' },
  { table: 'faq_items' },
  { table: 'membership_packages' },
  { table: 'legal_documents', authors: ['created_by'] },
  { table: 'blog_posts', authors: ['created_by', 'updated_by'] },
  { table: 'blog_images', authors: ['created_by'] },
  // A story made from a match belongs to the two clients of that match; those typed in by hand are content.
  {
    table: 'success_stories',
    authors: ['created_by', 'consent_recorded_by', 'removed_by'],
    where: 'match_id IS NULL AND removed_at IS NULL',
  },
] as const satisfies readonly { table: string; authors?: string[]; where?: string }[];

type Row = Record<string, unknown>;
type Files = Pick<FileStorage, 'get' | 'put' | 'delete'>;

const inAgency = (client: PoolClient, id: string) =>
  client.query("SELECT set_config('app.agency_id', $1, true)", [id]);

/** One agency as plain values; timestamps stay text, so nothing is rounded on the way to the copy. */
async function readAgency(client: PoolClient, id: string): Promise<Row> {
  await inAgency(client, id);
  const { rows } = await client.query(
    'SELECT to_jsonb(a) AS row FROM matrimony.agencies a WHERE id = $1',
    [id],
  );
  if (!rows[0]) throw new Error('No such agency in the database');
  return rows[0].row as Row;
}

async function readContent(client: PoolClient, id: string) {
  const content: { table: string; authors: readonly string[]; rows: Row[] }[] = [];
  for (const part of CONTENT) {
    const { rows } = await client.query(
      `SELECT to_jsonb(t) AS row FROM matrimony.${part.table} t
        WHERE agency_id = $1 ${'where' in part ? `AND ${part.where}` : ''}`,
      [id],
    );
    content.push({
      table: part.table,
      authors: 'authors' in part ? part.authors : [],
      rows: rows.map(({ row }) => row as Row),
    });
  }
  return content;
}
type Content = Awaited<ReturnType<typeof readContent>>;

/** The files the copied content shows, below the agency's own folder. */
function filesOf(agency: Row, content: Content): string[] {
  const rows = (table: string) => content.find((part) => part.table === table)!.rows;
  const site = JSON.stringify(agency.public_config).matchAll(
    /\/api\/v1\/public\/branding\/([A-Za-z0-9._-]+)/g,
  );
  return [
    ...new Set([
      ...[...site].map(([, file]) => `branding/${file}`),
      ...rows('success_stories').flatMap((row) =>
        row.photo_file ? [`stories/${row.photo_file as string}`] : [],
      ),
      ...rows('blog_images').map((row) => `blog/${blogImageFile(row.id as string)}`),
    ]),
  ];
}

const insert = (client: PoolClient, table: string, row: Row) =>
  client.query(
    `INSERT INTO matrimony.${table} SELECT * FROM jsonb_populate_record(null::matrimony.${table}, $1::jsonb)`,
    [JSON.stringify(row)],
  );

export interface Split {
  /** The agency that everything belongs to now, and the live address it still has. */
  from: string;
  live: string;
  test: string;
}

async function read(client: PoolClient, { from, live }: Omit<Split, 'test'>) {
  const agency = await readAgency(client, from);
  if (agency.is_test) throw new Error('This agency is already the test one');
  if (agency.hostname !== live) throw new Error(`Its address is ${agency.hostname as string}`);
  const content = await readContent(client, from);
  return { agency, content, files: filesOf(agency, content) };
}

/** Makes the new agency and hands it the live address, all or nothing. Gives the new agency's id. */
export async function split(pool: Pool, storage: Files, input: Split) {
  if (input.test === input.live) throw new Error('The test site needs an address of its own');
  const to = randomUUID();
  const copied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { agency, content, files } = await read(client, input);
    const slug = agency.slug as string;
    const code = agency.app_code as string | null;
    const missing: string[] = [];
    for (const file of files) {
      const bytes = await storage.get(`${input.from}/${file}`);
      if (!bytes) {
        missing.push(file);
        continue;
      }
      copied.push(`${to}/${file}`);
      await storage.put(`${to}/${file}`, bytes, 'image/webp');
    }
    // Frees the address, the name in addresses and the app code before the new agency takes them.
    const { rowCount } = await client.query(
      `UPDATE matrimony.agencies SET hostname = $2, slug = $3, app_code = $4, is_test = true WHERE id = $1`,
      [input.from, input.test, `${slug}-test`, code && `${code.slice(0, 8)}TEST`],
    );
    if (rowCount !== 1) throw new Error('The old agency could not be changed');
    await inAgency(client, to);
    const now = new Date().toISOString();
    await insert(client, 'agencies', { ...agency, id: to, created_at: now, updated_at: now });
    const author = randomUUID();
    await client.query(
      `INSERT INTO matrimony.accounts (agency_id, id, role, display_name, email, auth_issuer, auth_subject, status)
       VALUES ($1, $2::uuid, 'admin', 'Administrator', $3, 'local', ($2::uuid)::text, 'disabled')`,
      [to, author, PLACEHOLDER],
    );
    for (const { table, authors, rows } of content)
      for (const row of rows)
        await insert(client, table, {
          ...row,
          agency_id: to,
          ...Object.fromEntries(authors.map((by) => [by, row[by] === null ? null : author])),
        });
    await client.query('COMMIT');
    return { id: to, files: copied.length, missing, content };
  } catch (error) {
    await client.query('ROLLBACK');
    for (const key of copied) await storage.delete(key).catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Turns the switched-off account `split` made into the agency's first administrator. */
export async function firstAdmin(
  pool: Pool,
  agencyId: string,
  person: { email: string; name: string; passwordHash: string },
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await inAgency(client, agencyId);
    const { rows } = await client.query(
      `UPDATE matrimony.accounts
          SET email = $3, email_verified_at = now(), display_name = $4, status = 'active'
        WHERE agency_id = $1 AND email = $2 AND status = 'disabled' RETURNING id`,
      [agencyId, PLACEHOLDER, person.email, person.name],
    );
    if (!rows[0]) throw new Error('This agency already has its first administrator');
    await client.query(
      `INSERT INTO matrimony.account_credentials (agency_id, account_id, password_hash) VALUES ($1, $2, $3)`,
      [agencyId, rows[0].id, person.passwordHash],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** What would be copied and what stays, with the enquiries and people to look at before the switch. */
async function plan(pool: Pool, storage: Files, input: Omit<Split, 'test'>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const { agency, content, files } = await read(client, input);
    console.log(`${agency.name as string} (${input.live}) would become the test agency.\n`);
    console.log('Copied to the new agency:');
    console.table(content.map(({ table, rows }) => ({ table, rows: rows.length })));
    const missing: string[] = [];
    for (const file of files) if (!(await storage.get(`${input.from}/${file}`))) missing.push(file);
    console.log(
      `Files: ${files.length}${missing.length ? `, not found: ${missing.join(', ')}` : ''}`,
    );
    const count = async (sql: string) =>
      (await client.query(sql, [input.from])).rows as Record<string, unknown>[];
    console.log('\nStays with the test agency. Look for real people here first:');
    console.table(
      await count(
        `SELECT role, status, count(*)::int AS accounts, max(created_at)::date::text AS newest,
                count(*) FILTER (WHERE email LIKE '%.invalid')::int AS made_up
           FROM matrimony.accounts WHERE agency_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
    );
    console.table(
      await count(
        `SELECT count(*)::int AS enquiries, max(created_at)::date::text AS newest,
                count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS last_7_days
           FROM matrimony.website_leads WHERE agency_id = $1`,
      ),
    );
    console.table(
      await count(
        `SELECT (SELECT count(*)::int FROM matrimony.campaign_links WHERE agency_id = $1) AS campaign_links,
                (SELECT count(*)::int FROM matrimony.payment_receiving_accounts WHERE agency_id = $1) AS receiving_accounts`,
      ),
    );
    console.log(
      'Links already shared for a campaign stop counting: make them again in the new agency.',
    );
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      live: { type: 'string' },
      test: { type: 'string' },
      email: { type: 'string' },
      name: { type: 'string' },
    },
  });
  const command = z.enum(['plan', 'split', 'first-admin']).parse(positionals[0]);
  const host = z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/);
  const live = host.parse(values.live);
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL is required');
  const config = loadConfig(process.env);
  const from = config.TENANT_HOSTS[live];
  if (!from) throw new Error(`${live} is not in TENANT_HOSTS`);
  const pool = new Pool({
    connectionString: url,
    max: 1,
    ssl: databaseSsl(process.env.DB_SSL !== 'disable', process.env.DB_CA_FILE || undefined),
  });
  try {
    if (command === 'first-admin') {
      const email = emailSchema.parse(values.email);
      const name = z.string().trim().min(1).max(80).parse(values.name);
      const password = newPasswordSchema.parse(await readHidden('Password (not shown): '));
      if (passwordMatchesEmail(password, email))
        throw new Error('The password must not be the email address');
      await firstAdmin(pool, from, {
        email,
        name,
        passwordHash: await new PasswordHasher().hash(password),
      });
      console.log(`${email} can sign in at ${live}.`);
    } else if (command === 'plan') {
      await plan(pool, createFileStorage(config), { from, live });
    } else {
      const test = host.parse(values.test);
      if (config.TENANT_HOSTS[test] || config.PLATFORM_HOST === test)
        throw new Error(`${test} is already in use`);
      const done = await split(pool, createFileStorage(config), { from, live, test });
      console.log(`Done. Copied ${done.files} files.`);
      if (done.missing.length) console.log(`Not found, so not copied: ${done.missing.join(', ')}`);
      const hosts = Object.entries(config.TENANT_HOSTS).map(([name, id]) => [
        name,
        id === from ? done.id : id,
      ]);
      console.log(
        'Put this line in the backend settings in place of the old one, then restart it:\n',
      );
      console.log(
        `TENANT_HOSTS=${JSON.stringify({ ...Object.fromEntries(hosts), [test]: from })}\n`,
      );
    }
  } finally {
    await pool.end();
  }
}
