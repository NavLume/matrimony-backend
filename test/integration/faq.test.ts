import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { FaqRepository } from '../../src/db/raw/repository/faq-repository.js';
import { FaqDbService } from '../../src/db/service/faq-db-service.js';
import { AppError } from '../../src/exception/app-error.js';
import { FaqService } from '../../src/service/faq-service.js';
import type { ProfileActor } from '../../src/service/profile-service.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

const refused = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

await test('the FAQ on real PostgreSQL', async (t) => {
  await migrate(databaseUrl, false);
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query(`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='scaffold_test_app') THEN
 CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
 GRANT matrimony_runtime TO scaffold_test_app;`);

  const tag = randomUUID().slice(0, 8);
  const agencyId = randomUUID();
  const elsewhereId = randomUUID();
  await admin.query(
    `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Faq one'),($4,$5,$6,'Faq two')`,
    [
      agencyId,
      `faq-${tag}`,
      `faq-${tag}.localhost`,
      elsewhereId,
      `faq2-${tag}`,
      `faq2-${tag}.localhost`,
    ],
  );
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href, max: 4 }));
  t.after(async () => {
    await db.close();
    await admin.end();
  });
  const faq = new FaqService(new FaqDbService(db, new FaqRepository(), new EventRepository()));
  const account = async (role: ProfileActor['role'], inAgency = agencyId) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO matrimony.accounts(id,agency_id,role,display_name,status,email,auth_issuer,auth_subject)
       VALUES ($1,$2,$3,'Staff','active',$4,'https://test.example',$5)`,
      [id, inAgency, role, `${id}@example.com`, id],
    );
    return { agencyId: inAgency, accountId: id, role } as ProfileActor;
  };
  const boss = await account('admin');
  const foreignBoss = await account('admin', elsewhereId);

  await t.test('a new agency starts empty; topics and questions are added in order', async () => {
    assert.deepEqual(await faq.adminList(boss), []);
    let list = await faq.createTopic(
      boss,
      { icon: 'building', title: { bn: 'আমাদের', en: 'About' } },
      'c',
    );
    list = await faq.createTopic(boss, { icon: 'receipt', title: { bn: 'ফি', en: 'Fees' } }, 'c');
    const [about, fees] = list as [(typeof list)[0], (typeof list)[0]];
    const item = (topicId: string, en: string, visible = true) => ({
      topicId,
      question: { bn: `${en} প্রশ্ন`, en },
      answer: { bn: 'উত্তর', en: `Answer to ${en}` },
      visible,
    });
    await faq.createItem(boss, item(about.id, 'Since when?'), 'c');
    await faq.createItem(boss, item(about.id, 'How big?', false), 'c');
    list = await faq.createItem(boss, item(fees.id, 'Refund?'), 'c');
    assert.deepEqual(
      list.map((topic) => topic.items.map((entry) => entry.question.en)),
      [['Since when?', 'How big?'], ['Refund?']],
    );

    // The public page: hidden questions left out.
    const shown = await faq.publicList(agencyId);
    assert.deepEqual(
      shown.map((topic) => topic.items.map((entry) => entry.question.en)),
      [['Since when?'], ['Refund?']],
    );

    // Move a question to the other topic, then reorder and remove.
    const since = list[0]!.items[0]!;
    list = await faq.updateItem(boss, since.id, { ...item(fees.id, 'Since when?') }, 'c');
    assert.deepEqual(
      list[1]!.items.map((entry) => entry.question.en),
      ['Refund?', 'Since when?'],
    );
    list = await faq.reorderItems(boss, fees.id, list[1]!.items.map((e) => e.id).reverse(), 'c');
    assert.deepEqual(
      list[1]!.items.map((entry) => entry.question.en),
      ['Since when?', 'Refund?'],
    );
    list = await faq.reorderTopics(boss, [fees.id, about.id], 'c');
    assert.deepEqual(
      list.map((topic) => topic.title.en),
      ['Fees', 'About'],
    );
    await assert.rejects(faq.removeTopic(boss, fees.id, 'c'), refused(409, 'FAQ_TOPIC_NOT_EMPTY'));
    const howBig = list[1]!.items[0]!;
    list = await faq.removeItem(boss, howBig.id, 'c');
    list = await faq.removeTopic(boss, about.id, 'c');
    assert.deepEqual(
      list.map((topic) => topic.title.en),
      ['Fees'],
    );

    // The rows stay, marked removed; every change wrote an event.
    const kept = await admin.query(
      `SELECT count(*)::int AS n FROM matrimony.faq_items WHERE agency_id = $1 AND removed_at IS NOT NULL`,
      [agencyId],
    );
    assert.equal(kept.rows[0].n, 1);
    const events = await admin.query(
      `SELECT count(*)::int AS n FROM matrimony.event_outbox WHERE agency_id = $1 AND event ->> 'type' LIKE 'faq.%'`,
      [agencyId],
    );
    assert.equal(events.rows[0].n, 10);
  });

  await t.test('another agency sees none of it and cannot change it', async () => {
    assert.deepEqual(await faq.publicList(elsewhereId), []);
    const mine = await faq.adminList(boss);
    const topicId = mine[0]!.id;
    await assert.rejects(
      faq.updateTopic(foreignBoss, topicId, { icon: 'help', title: { bn: '', en: 'Taken' } }, 'c'),
      refused(404, 'FAQ_TOPIC_NOT_FOUND'),
    );
    await assert.rejects(
      faq.createItem(
        foreignBoss,
        { topicId, question: { bn: '', en: 'Q' }, answer: { bn: '', en: 'A' }, visible: true },
        'c',
      ),
      refused(404, 'FAQ_TOPIC_NOT_FOUND'),
    );
    const itemId = mine[0]!.items[0]!.id;
    await assert.rejects(
      faq.removeItem(foreignBoss, itemId, 'c'),
      refused(404, 'FAQ_ITEM_NOT_FOUND'),
    );
  });

  await t.test('the runtime role can never delete a row', async () => {
    const runtime = new Pool({ connectionString: runtimeUrl.href, max: 1 });
    t.after(() => runtime.end());
    await assert.rejects(
      runtime.query(`DELETE FROM matrimony.faq_items WHERE agency_id = $1`, [agencyId]),
      (error: unknown) => (error as { code?: string }).code === '42501',
    );
  });
});
