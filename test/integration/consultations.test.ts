import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { consultationCodeSchema, unverifiedInputSchema } from '../../src/bo/consultation.js';
import { Database } from '../../src/db/config/database.js';
import { ConsultationRepository } from '../../src/db/raw/repository/consultation-repository.js';
import { EventRepository } from '../../src/db/raw/repository/event-repository.js';
import { SettingsRepository } from '../../src/db/raw/repository/settings-repository.js';
import { ConsultationDbService } from '../../src/db/service/consultation-db-service.js';
import { SettingsDbService } from '../../src/db/service/settings-db-service.js';
import { ConsultationProcess } from '../../src/process/consultation-process.js';
import { ConsultationService } from '../../src/service/consultation-service.js';
import { SettingsService } from '../../src/service/settings-service.js';

// Talk to us, reworked (owner, 19 December 2026; docs/features/talk-to-an-adviser.md), on real PostgreSQL: a lead
// without an office, the two numbers only in the answer that saves it (from the private settings, never the public
// content), the option picked recorded on the lead (migration 104), and the form with text messages off and on.

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('talk to us on real PostgreSQL: no office, private numbers, the option picked, codes off and on', async (t) => {
  await migrate(databaseUrl, false);
  const operator = new Pool({ connectionString: databaseUrl });
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href }));
  t.after(async () => {
    await db.close();
    await operator.end();
  });
  await operator.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'scaffold_test_app') THEN
    CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
    GRANT matrimony_runtime TO scaffold_test_app;`);

  const agencyId = randomUUID();
  const otherAgency = randomUUID();
  // The public content has its own numbers (a branch line and a contact line); they must never be given out here.
  const publicConfig = {
    contact: { phone: '+880 2 5555 5555' },
    branches: [{ name: { en: 'Gulshan' }, phone: '+880 2 4444 4444' }],
  };
  for (const id of [agencyId, otherAgency])
    await operator.query(
      `INSERT INTO matrimony.agencies (id, slug, hostname, name, public_config)
       VALUES ($1, $2, $3, $2, $4::jsonb)`,
      [
        id,
        `talk-${id.slice(0, 8)}`,
        `talk-${id.slice(0, 8)}.localhost`,
        JSON.stringify(publicConfig),
      ],
    );
  const adminId = randomUUID();
  const agentId = randomUUID();
  for (const [id, role] of [
    [adminId, 'admin'],
    [agentId, 'agent'],
  ] as const)
    await operator.query(
      `INSERT INTO matrimony.accounts (id, agency_id, role, display_name, status, email, auth_issuer, auth_subject)
       VALUES ($1, $2, $3, $3::text, 'active', $4, 'https://test.example', ($1::uuid)::text)`,
      [id, agencyId, role, `${id}@example.com`],
    );
  const admin = { agencyId, accountId: adminId, role: 'admin' as const };

  const service = new ConsultationService(
    new ConsultationDbService(db, new ConsultationRepository(), new EventRepository()),
  );
  const settings = new SettingsService(
    new SettingsDbService(db, new SettingsRepository(), new EventRepository()),
  );
  const lead = async (reference: string) =>
    (
      await operator.query(
        `SELECT office, heard_from, email, verified_at, callback_requested_at, code_sent_at, ticket_hash,
                chosen_option, option_chosen_at, call_clicked_at, whatsapp_opened_at, assigned_agent_id
           FROM matrimony.website_leads WHERE agency_id = $1 AND reference = $2`,
        [agencyId, reference],
      )
    ).rows[0] as Record<string, unknown>;
  const events = async (type: string) =>
    Number(
      (
        await operator.query(
          `SELECT count(*) FROM matrimony.event_outbox WHERE agency_id = $1 AND event->>'type' = $2`,
          [agencyId, type],
        )
      ).rows[0].count,
    );
  const details = (phone: string, extra: object = {}) =>
    unverifiedInputSchema.parse({
      name: 'Rahima',
      phone,
      email: 'rahima@example.com',
      heardFrom: 'facebook',
      origin: { utmSource: 'facebook', utmCampaign: 'winter' },
      ...extra,
    });

  await t.test(
    'the admin sets the two numbers in the private settings; empty clears one',
    async () => {
      const current = await settings.get(admin);
      assert.equal(current.leads.adviserPhone, null);
      const saved = await settings.save(
        admin,
        {
          attention: current.attention,
          messaging: current.messaging,
          assignment: current.assignment,
          leads: { adviserPhone: '+8809612345678', whatsappPhone: '+8801711111111' },
        },
        't',
      );
      assert.equal(saved.leads.adviserPhone, '+8809612345678');
      assert.equal(saved.leads.whatsappPhone, '+8801711111111');
      assert.equal(saved.leads.followUpHours, current.leads.followUpHours, 'the rest is kept');
      const row = (
        await operator.query(
          'SELECT settings, public_config FROM matrimony.agencies WHERE id = $1',
          [agencyId],
        )
      ).rows[0];
      assert.equal(row.settings.leads.adviserPhone, '+8809612345678');
      assert.doesNotMatch(
        JSON.stringify(row.public_config),
        /9612345678|1711111111/,
        'never in the public content the website reads',
      );
    },
  );

  await t.test(
    'a lead without an office is saved unverified, and only its answer carries the numbers',
    async () => {
      const result = await service.requestUnverified(
        agencyId,
        details('+8801712000001'),
        'talk.test',
      );
      assert.deepEqual(
        [result.adviserPhone, result.whatsappPhone, result.verified, result.returning],
        ['+8809612345678', '+8801711111111', false, false],
      );
      assert.doesNotMatch(JSON.stringify(result), /5555|4444/, 'no public or branch number');
      const row = await lead(result.reference);
      assert.equal(row.office, null);
      assert.equal(row.heard_from, 'facebook');
      assert.equal(row.email, 'rahima@example.com');
      assert.equal(row.verified_at, null);
      assert.ok(row.callback_requested_at, 'kept as a call request staff follow up');
      assert.equal(row.assigned_agent_id, agentId);
      assert.equal(typeof row.ticket_hash, 'string');
      assert.notEqual(row.ticket_hash, result.ticket);
      // A branch page link may still attach its office.
      const branch = await service.requestUnverified(
        agencyId,
        details('+8801712000002', { office: 0 }),
        null,
      );
      assert.equal((await lead(branch.reference)).office, 'Gulshan');
    },
  );

  await t.test(
    'the option picked is recorded on the lead, the latest one, with an event on each change',
    async () => {
      const result = await service.requestUnverified(agencyId, details('+8801712000003'), null);
      const act = (action: 'adviser' | 'call' | 'whatsapp') =>
        service.act(agencyId, result.reference, { ticket: result.ticket, action });
      const before = await events('lead.option_chosen');
      await act('adviser');
      let row = await lead(result.reference);
      assert.equal(row.chosen_option, 'adviser');
      assert.ok(row.option_chosen_at);
      assert.equal(row.call_clicked_at, null, 'showing the number is not dialling it');
      await act('call');
      row = await lead(result.reference);
      assert.ok(row.call_clicked_at);
      await act('whatsapp');
      row = await lead(result.reference);
      assert.equal(row.chosen_option, 'whatsapp');
      assert.ok(row.whatsapp_opened_at);
      assert.equal((await events('lead.option_chosen')) - before, 2);
      // Staff read the pick on the Enquiries list.
      const listed = (await service.list(admin, {})).find((l) => l.reference === result.reference)!;
      assert.equal(listed.chosenOption, 'whatsapp');
      assert.ok(listed.optionChosenAt);
      assert.equal(listed.heardFrom, 'facebook');
      assert.equal(listed.office, null);
      // A wrong ticket does nothing.
      await assert.rejects(
        service.act(agencyId, result.reference, { ticket: 'x'.repeat(43), action: 'adviser' }),
        { code: 'NOT_FOUND' },
      );
    },
  );

  await t.test(
    'the database keeps the pick and its time together and refuses an unknown option',
    async () => {
      const result = await service.requestUnverified(agencyId, details('+8801712000004'), null);
      await assert.rejects(
        operator.query(
          `UPDATE matrimony.website_leads SET chosen_option = 'office', option_chosen_at = now()
          WHERE agency_id = $1 AND reference = $2`,
          [agencyId, result.reference],
        ),
        /check constraint/,
      );
      await assert.rejects(
        operator.query(
          `UPDATE matrimony.website_leads SET chosen_option = 'adviser'
          WHERE agency_id = $1 AND reference = $2`,
          [agencyId, result.reference],
        ),
        /website_leads_chosen_option_time/,
      );
    },
  );

  await t.test(
    'an unproved request on a proved number keeps the proved ticket and says nothing',
    async () => {
      const proved = await service.start(agencyId, details('+8801712000005'), null);
      assert.equal(proved.verified, true);
      assert.equal(proved.adviserPhone, '+8809612345678');
      const stranger = await service.requestUnverified(agencyId, details('+8801712000005'), null);
      assert.equal(stranger.returning, false);
      await assert.rejects(
        service.act(agencyId, stranger.reference, { ticket: stranger.ticket, action: 'adviser' }),
        { code: 'NOT_FOUND' },
      );
      await service.act(agencyId, proved.reference, { ticket: proved.ticket, action: 'adviser' });
      assert.equal((await lead(proved.reference)).chosen_option, 'adviser');
    },
  );

  await t.test(
    'text messages off: the form saves the lead at once and answers with the numbers',
    async () => {
      const off = new ConsultationProcess(service, undefined);
      const outcome = await off.sendCode(
        { agencyId, agencyName: 'MSBD' },
        consultationCodeSchema.parse({
          name: 'Karim',
          phone: '+8801712000006',
          heardFrom: 'friend',
          locale: 'bn',
        }),
        null,
      );
      assert.equal(outcome.status, 'saved');
      if (outcome.status !== 'saved') return;
      assert.equal(outcome.adviserPhone, '+8809612345678');
      const row = await lead(outcome.reference);
      assert.equal(row.verified_at, null);
      assert.equal(row.code_sent_at, null, 'no code was asked for');
      assert.equal(row.heard_from, 'friend');
    },
  );

  await t.test(
    'text messages on: a code is sent first, no number before it is typed, then the numbers',
    async () => {
      const sent: string[] = [];
      const on = new ConsultationProcess(service, {
        sendLeadCode: async (_context, phone) => {
          sent.push(phone);
          return { resendAfter: 60, expiresIn: 300 };
        },
        checkLeadCode: async () => undefined,
      });
      const form = consultationCodeSchema.parse({
        name: 'Salma',
        phone: '+8801712000007',
        locale: 'en',
      });
      const outcome = await on.sendCode({ agencyId, agencyName: 'MSBD' }, form, null);
      assert.deepEqual(outcome, { status: 'code_sent', resendAfter: 60, expiresIn: 300 });
      assert.deepEqual(sent, ['+8801712000007']);
      const kept = (
        await operator.query(
          `SELECT reference, code_sent_at, verified_at FROM matrimony.website_leads
          WHERE agency_id = $1 AND phone_e164 = $2`,
          [agencyId, '+8801712000007'],
        )
      ).rows[0];
      assert.ok(kept.code_sent_at, 'the lead is kept before the code is typed');
      assert.equal(kept.verified_at, null);
      const rest = { ...form, locale: undefined };
      const result = await on.submit(agencyId, { ...rest, name: 'Salma', code: '123456' }, null);
      assert.equal(result.reference, kept.reference);
      assert.equal(result.verified, true);
      assert.equal(result.whatsappPhone, '+8801711111111');
    },
  );

  await t.test('no number set: the answer says so (null) and the lead is still saved', async () => {
    const current = await settings.get(admin);
    await settings.save(
      admin,
      { ...current, leads: { adviserPhone: null, whatsappPhone: null } },
      't',
    );
    const result = await service.requestUnverified(agencyId, details('+8801712000008'), null);
    assert.equal(result.adviserPhone, null);
    assert.equal(result.whatsappPhone, null);
    assert.ok(await lead(result.reference));
  });

  await t.test('another agency sees none of these leads', async () => {
    const theirs = await db.transaction(otherAgency, (tx) =>
      tx.query(`SELECT count(*)::int AS n FROM matrimony.website_leads`),
    );
    assert.equal(theirs.rows[0].n, 0);
  });
});
