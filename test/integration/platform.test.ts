import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { Database } from '../../src/db/config/database.js';
import { LeadReportRepository } from '../../src/db/raw/repository/lead-report-repository.js';
import { PlatformRepository } from '../../src/super-admin/db/repository/platform-repository.js';
import { PlatformDbService } from '../../src/super-admin/db/platform-db-service.js';
import type { LeadSource } from '../../src/bo/consultation.js';
import { bdMonth, type PlatformPerson } from '../../src/super-admin/bo/platform.js';
import { PlatformService } from '../../src/super-admin/service/platform-service.js';

// Needs only PostgreSQL. The database must be the isolated test one.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== '/matrimony_scaffold_test')
  throw new Error('Set TEST_DATABASE_URL to the isolated database matrimony_scaffold_test');

await test('the platform panel on real PostgreSQL', async (t) => {
  await migrate(databaseUrl, false);
  const owner = new Pool({ connectionString: databaseUrl, max: 2 });
  await owner.query(`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='scaffold_test_app') THEN
 CREATE ROLE scaffold_test_app LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS; END IF; END $$;
 GRANT matrimony_runtime TO scaffold_test_app;`);
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'scaffold_test_app';
  runtimeUrl.password = 'test-only';
  const db = new Database(new Pool({ connectionString: runtimeUrl.href, max: 4 }));
  t.after(async () => {
    await db.close();
    await owner.end();
  });

  const tag = randomUUID().slice(0, 8);
  const [one, two] = [randomUUID(), randomUUID()];
  for (const [id, name] of [
    [one, 'one'],
    [two, 'two'],
  ])
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,$4)`,
      [id, `${name}-${tag}`, `${name}-${tag}.localhost`, `Agency ${name}`],
    );
  const operatorId = randomUUID();
  await owner.query(
    `INSERT INTO matrimony.platform_operators(id,email,display_name,password_hash) VALUES ($1,$2,'Owner','x')`,
    [operatorId, `owner-${tag}@example.com`],
  );

  const code = () => {
    const letters = randomUUID()
      .replace(/[^a-f2-9]/g, '')
      .toUpperCase()
      .padEnd(8, 'Z');
    return `${letters.slice(0, 4)}-${letters.slice(4, 8)}`;
  };
  /** A client, matched unless said otherwise, the office entered (or, `online`, who registered themselves), an enquiry (made `leadDaysAgo`) when they came through one, and one payment made today. */
  const client = async (
    agencyId: string,
    amount: number,
    leadDaysAgo: number | null,
    online = false,
    matched = true,
  ) => {
    const agent = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.accounts(id,agency_id,role,display_name,status,email,auth_issuer,auth_subject)
       VALUES ($1,$2,'agent','Agent',$3,$4,'https://test.example',$5)`,
      [agent, agencyId, 'active', `${agent}@example.com`, agent],
    );
    const profile = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.member_profiles(id,agency_id,member_code,created_by_account_id,assigned_agent_id,service_mode,full_name,status)
       VALUES ($1,$2,$3,$4,$4,$5,'Secret Name',$6)`,
      [
        profile,
        agencyId,
        `M${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`,
        agent,
        online ? 'self_service' : 'assisted',
        matched ? 'matched' : 'active',
      ],
    );
    if (leadDaysAgo !== null)
      await owner.query(
        `INSERT INTO matrimony.website_leads(agency_id,name,phone_e164,kind,reference,source,client_profile_id,linked_at,linked_by,link_method,created_at)
         VALUES ($1,'Secret Name','+8801712345678','consultation',$2,'qr',$3,now(),$5,'staff',now() - make_interval(days => $4))`,
        [agencyId, code(), profile, leadDaysAgo, agent],
      );
    await owner.query(
      `INSERT INTO matrimony.client_payments(agency_id,profile_id,stage,amount,paid_on,method,received_by)
       VALUES ($1,$2,'registration',$3,(now() AT TIME ZONE 'Asia/Dhaka')::date,'cash',$4)`,
      [agencyId, profile, amount, agent],
    );
    return { profile, agent };
  };
  await client(one, 1000, 0);
  await client(one, 500, null);
  await client(two, 70000, 0);

  const files = { get: async (key: string) => (key.startsWith('kept') ? Buffer.from(key) : null) };
  const platform = new PlatformDbService(db, new PlatformRepository(), new LeadReportRepository());
  const service = new PlatformService(platform, [one, two], files);
  const month = bdMonth(new Date());
  const someone = { id: operatorId, email: 'a@b.test', displayName: 'Owner' };

  await t.test('each agency is read apart, and the totals add up', async () => {
    const overview = await service.overview({});
    const [first, second] = overview.agencies;
    assert.equal(first!.month.collected, 1500);
    assert.equal(first!.month.share, 450);
    assert.equal(first!.standing.clients, 2);
    assert.equal(first!.standing.fromLead, 1);
    assert.equal(first!.standing.office, 1);
    assert.equal(second!.month.collected, 70000);
    assert.equal(overview.months.length, 12);
    assert.equal(overview.months.at(-1)!.collected, 71500);
    assert.equal(overview.months.at(-1)!.month, month);
  });

  await t.test('money lists every payment with whose it is and how that client came', async () => {
    const money = await service.money(one, {});
    assert.deepEqual(
      money.payments.map((p) => [p.amount, p.origin] as const).sort((a, b) => a[0] - b[0]),
      [
        [500, 'office'],
        [1000, 'enquiry'],
      ],
    );
    assert.equal(money.share, 450);
    const leads = await service.leads(one, { filter: 'paid', page: 1 });
    assert.equal(leads.total, 1);
    // An enquiry is shown as the visitor left it (the owners' decision).
    assert.equal(leads.items[0]!.name, 'Secret Name');
    assert.equal(leads.items[0]!.phone, '+8801712345678');
    const reference = leads.items[0]!.reference!;
    const found = async (query: { q?: string; source?: LeadSource }) =>
      (await service.leads(one, { filter: 'all', page: 1, ...query })).items.map((l) => l.name);
    for (const q of [
      'secret',
      reference,
      reference.toLowerCase().replace('-', ''),
      '01712345678',
      '+880 1712-345678',
      '০১৭১২৩৪৫৬৭৮',
      '017',
      '5678',
    ])
      assert.ok((await found({ q })).includes('Secret Name'), q);
    // A wildcard is a plain character, and nothing else is found by it.
    for (const q of ['%', 'Nobody', '01799999999']) assert.deepEqual(await found({ q }), [], q);
    const source = leads.items[0]!.source;
    const other = source === 'qr' ? 'google' : 'qr';
    assert.ok((await found({ source })).includes('Secret Name'));
    assert.ok(!(await found({ source: other })).includes('Secret Name'));
    assert.equal(leads.items[0]!.paid, 1000);
    assert.equal((await service.leads(one, { filter: 'no_client', page: 1 })).total, 0);
    assert.equal((await service.staff(one)).staff.length, 2);
    // The client's own name goes with their member ID; the figures over all agencies name nobody.
    for (const row of [...money.payments, ...money.fees, leads.items[0]!.client!])
      assert.deepEqual([row.name, row.phone, row.email], ['Secret Name', null, null]);
    const figures = JSON.stringify([await service.staff(one), await service.overview({})]);
    assert.ok(!figures.includes('Secret Name'));
    assert.ok(!figures.includes('12345678'));
  });

  await t.test('off and on: the site goes, comes back, and both are in the log', async () => {
    const me = { id: operatorId, email: 'x', displayName: 'Owner' };
    const active = () =>
      db.transaction(
        two,
        async (tx) =>
          (
            await tx.query(`SELECT 1 FROM matrimony.agencies WHERE id=$1 AND status='active'`, [
              two,
            ])
          ).rowCount,
      );
    await service.setStatus(
      me,
      two,
      { status: 'suspended', reason: 'Asked to stop', confirm: `two-${tag}.localhost` },
      'r1',
    );
    assert.equal(await active(), 0);
    assert.equal((await service.overview({})).attention.at(-1)!.kind, 'suspended');
    await service.setStatus(me, two, { status: 'active', reason: 'They are back' }, 'r2');
    await service.setStatus(me, two, { status: 'active', reason: 'Once again' }, 'r3');
    assert.equal(await active(), 1);
    const log = await service.audit(someone, { agencyId: two, page: 1 }, 'r');
    assert.deepEqual(
      log.items.map((item) => [item.action, item.agency, item.reason]),
      [
        ['agency.activated', 'Agency two', 'They are back'],
        ['agency.suspended', 'Agency two', 'Asked to stop'],
      ],
    );
  });

  await t.test('every client counts, however they came, and how is kept apart', async () => {
    const three = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency three')`,
      [three, `three-${tag}`, `three-${tag}.localhost`],
    );
    await client(three, 1, 0); // entered by the office, with an enquiry
    await client(three, 20, null); // entered by the office
    await client(three, 300, null, true); // registered online
    await client(three, 4000, -1, true, false); // registered online, enquired later, not matched
    const service = new PlatformService(platform, [three], files);
    const money = await service.money(three, {});
    assert.deepEqual(
      money.payments.map((p) => [p.amount, p.origin] as const).sort((a, b) => a[0] - b[0]),
      [
        [1, 'enquiry'],
        [20, 'office'],
        [300, 'online'],
        [4000, 'enquiry'],
      ],
    );
    assert.deepEqual([money.collected, money.share], [4321, 1296]);
    // A fee asked for by name, paid through its own request, and one still open.
    const asked = await client(three, 5, null);
    for (const [position, name, status] of [
      [1, 'Registration fee', 'confirmed'],
      [2, 'Second part', 'open'],
    ] as const) {
      const [ask, request] = [randomUUID(), randomUUID()];
      await owner.query(
        `INSERT INTO matrimony.fee_instalments(agency_id,id,profile_id,position,name,amount,created_by,before_match)
         VALUES ($1,$2,$3,$4,$5,5,$6,true)`,
        [three, ask, asked.profile, position, name, asked.agent],
      );
      await owner.query(
        `INSERT INTO matrimony.payment_requests(agency_id,id,profile_id,stage,amount,reference_code,status,created_by,instalment_id)
         VALUES ($1,$2,$3,'registration',5,$4,$5,$6,$7)`,
        [three, request, asked.profile, `AB-2345${position + 1}`, status, asked.agent, ask],
      );
      if (status === 'confirmed') {
        // A payment made through a request always carries its claim, its bank credit and its receipt number.
        const [claim, credit] = [randomUUID(), randomUUID()];
        await owner.query(
          `INSERT INTO matrimony.payment_claims(agency_id,id,request_id,method,claimed_amount,status)
           VALUES ($1,$2,$3,'cash',5,'confirmed')`,
          [three, claim, request],
        );
        await owner.query(
          `INSERT INTO matrimony.bank_credits(agency_id,id,source,amount) VALUES ($1,$2,'cash',5)`,
          [three, credit],
        );
        await owner.query(
          `UPDATE matrimony.client_payments SET request_id=$2, claim_id=$3, bank_credit_id=$4,
                  verification='manual', verified_by=$5, receipt_no=1
            WHERE profile_id=$1`,
          [asked.profile, request, claim, credit, asked.agent],
        );
      }
    }
    const { fees } = await service.money(three, { month: 'all' });
    assert.equal(fees.length, 5);
    const theirs = fees.find((row) => row.parts.length === 2)!;
    assert.deepEqual(
      theirs.parts.map((part) => [part.name, part.state, part.payment?.amount ?? null]),
      [
        ['Registration fee', 'paid', 5],
        ['Second part', 'unpaid', null],
      ],
    );
    assert.equal(theirs.paid, 5);
    assert.ok(fees.every((row) => row.name === 'Secret Name'));
    assert.equal((await service.agency(three, {})).month.share, 1298);
    assert.equal((await service.dues(three)).officeShare, 8);
  });

  await t.test('leads, clients and receipts: what the owners follow, over all time', async () => {
    const four = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency four')`,
      [four, `four-${tag}`, `four-${tag}.localhost`],
    );
    const paid = await client(four, 10000, 40);
    const office = await client(four, 700, null);
    await owner.query(
      `INSERT INTO matrimony.website_leads(agency_id,name,phone_e164,kind,reference,source,status,created_at)
       VALUES ($1,'Secret Name','+8801712345678','consultation',$2,'google','new',now() - interval '40 days'),
              ($1,'Secret Name','+8801712345679','consultation',$3,'google','closed',now())`,
      [four, code(), code()],
    );
    // Given and turned down later still counts as given; suggested to staff only does not.
    for (const [from, to, state, decided] of [
      [paid.profile, office.profile, 'released', true],
      [office.profile, paid.profile, 'lapsed', false],
    ] as const)
      await owner.query(
        `INSERT INTO matrimony.client_candidates(agency_id,client_profile_id,candidate_profile_id,state,met_count,
           unmet_count,unknown_count,criteria,decided_by,decided_at)
         VALUES ($1,$2,$3,$4,0,0,0,'{}',$5,CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END)`,
        [four, from, to, state, decided ? paid.agent : null],
      );
    const extra = async (amount: number, more: string) =>
      (
        await owner.query<{ id: string }>(
          `INSERT INTO matrimony.client_payments(agency_id,profile_id,stage,amount,paid_on,method,received_by${more ? ',invoice_key,invoice_name,invoice_mime,invoice_size' : ''})
           VALUES ($1,$2,'success',$3,(now() AT TIME ZONE 'Asia/Dhaka')::date - 40,'bank',$4${more ? `,'${more}','a.png','image/png',5` : ''}) RETURNING id`,
          [four, paid.profile, amount, paid.agent],
        )
      ).rows[0]!.id;
    const withFile = await extra(2000, `kept-${tag}`);
    const cancelled = await extra(9999, '');
    await owner.query(
      `UPDATE matrimony.client_payments SET voided_at=now(), voided_by=$2, void_reason='Typed twice' WHERE id=$1`,
      [cancelled, paid.agent],
    );
    const service = new PlatformService(platform, [four], files);

    const { standing, latest } = await service.agency(four, {});
    assert.deepEqual(
      [standing.leads, standing.leadsClient, standing.leadsPaid, standing.leadsRemaining],
      [3, 1, 1, 1],
    );
    assert.deepEqual(
      [standing.given, standing.collected, standing.officePaid, standing.share],
      [1, 12700, 700, 3810],
    );
    assert.equal(latest.length, 4);

    const count = async (month: string | undefined, filter: 'all' | 'paid' | 'remaining') =>
      (await service.leads(four, { ...(month && { month }), filter, page: 1 })).total;
    assert.deepEqual(
      [await count('all', 'all'), await count('all', 'paid'), await count('all', 'remaining')],
      [3, 1, 1],
    );
    assert.equal(await count(undefined, 'all'), 1);
    assert.equal(
      (await service.leads(four, { month: 'all', filter: 'all', page: 1 })).funnel.total.leads,
      3,
    );

    const clients = await service.clients(four, { month: 'all', filter: 'all', page: 1 });
    assert.deepEqual(clients.items.map((c) => [c.origin, c.given, c.paid]).sort(), [
      ['enquiry', 1, 12000],
      ['office', 0, 700],
    ]);
    assert.equal(
      (await service.clients(four, { month: 'all', filter: 'not_given', page: 1 })).total,
      1,
    );
    // The overview's counts: everyone who joined, whatever the list is narrowed to.
    const listed = async (more: object) =>
      service.clients(four, { month: 'all', filter: 'all', page: 1, ...more });
    const { summary } = await listed({ filter: 'not_given' });
    assert.deepEqual(summary, clients.summary);
    assert.deepEqual(
      [summary.leads, summary.clients, summary.enquiry, summary.paid, summary.matched],
      [3, 2, 1, 2, 2],
    );
    for (const [filter, expected] of [
      ['fee_set', summary.feeSet],
      ['no_fee', summary.clients - summary.feeSet],
      ['paid', summary.paid],
      ['paid_up', summary.paidUp],
      ['matched', summary.matched],
    ] as const)
      assert.equal((await listed({ filter })).total, expected, filter);
    const came = [];
    for (const how of ['self', 'office', 'enquiry']) came.push((await listed({ came: how })).total);
    assert.deepEqual(came, [summary.self, summary.clients - summary.self, 1]);
    assert.equal((await listed({ came: 'enquiry' })).items[0]!.leadSource, 'qr');
    assert.equal((await listed({ month: '2020-01' })).summary.clients, 0);
    assert.ok(clients.items.every((c) => c.name === 'Secret Name' && c.phone === null));
    assert.ok(latest.every((p) => p.name === 'Secret Name'));
    const enquirer = clients.items.find((c) => c.origin === 'enquiry')!;
    const other = clients.items.find((c) => c.origin === 'office')!;
    // The biodata's contact comes first; without one, the account they sign in with.
    await owner.query(
      `INSERT INTO matrimony.profile_contacts(agency_id,profile_id,phone_e164,email) VALUES ($1,$2,'+8801812345678','Family@example.com')`,
      [four, enquirer.id],
    );
    const login = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.accounts(id,agency_id,role,display_name,status,email,phone_e164,auth_issuer,auth_subject)
       VALUES ($1,$2,'member','Login','active',$3,'+8801912345678','https://test.example',$4)`,
      [login, four, `login-${tag}@example.com`, login],
    );
    await owner.query(
      `UPDATE matrimony.member_profiles SET owner_account_id=$2, full_name='Rahima Khatun' WHERE id=$1`,
      [other.id, login],
    );
    const search = async (q: string) =>
      (await service.clients(four, { month: 'all', filter: 'all', page: 1, q })).items;
    const [byContact] = await search('family@EXAMPLE');
    assert.deepEqual(
      [byContact!.id, byContact!.phone, byContact!.email],
      [enquirer.id, '+8801812345678', 'Family@example.com'],
    );
    const [byLogin] = await search('rahima');
    assert.deepEqual(
      [byLogin!.id, byLogin!.phone, byLogin!.email],
      [other.id, '+8801912345678', `login-${tag}@example.com`],
    );
    for (const q of [other.memberCode.toLowerCase(), '01912345678', '+880 1912-345678', '০১৯১২'])
      assert.deepEqual(
        (await search(q)).map((c) => c.id),
        [other.id],
        q,
      );
    for (const q of ['%', '_', 'Nobody']) assert.deepEqual(await search(q), [], q);

    const money = await service.money(four, { month: 'all' });
    assert.deepEqual([money.collected, money.share], [12700, 3810]);
    // Every page says the same of a client.
    const who = ({ memberCode, name, phone, email }: PlatformPerson) => ({
      ...{ memberCode, name, phone, email },
    });
    const same = (people: PlatformPerson[]) => {
      for (const person of people)
        assert.deepEqual(
          who(person),
          who(person.memberCode === other.memberCode ? byLogin! : byContact!),
        );
      assert.equal(new Set(people.map((p) => p.memberCode)).size, 2);
    };
    same(money.payments);
    same(money.fees);
    same((await service.agency(four, {})).latest);
    same((await service.statement(four, {})).payments);
    const byId = new Map(money.payments.map((p) => [p.id, p]));
    assert.equal(byId.get(cancelled)!.cancelled, true);
    assert.deepEqual(
      [byId.get(withFile)!.file, byId.get(withFile)!.recordedBy],
      ['invoice', 'Agent'],
    );
    const now = await service.money(four, {});
    assert.deepEqual([now.payments.length, now.collected, now.share], [2, 10700, 3210]);

    const me = { id: operatorId, email: 'x', displayName: 'Owner' };
    const file = await service.paymentFile(me, four, withFile, 'r9');
    assert.equal(file.bytes.toString(), `kept-${tag}`);
    await assert.rejects(service.paymentFile(me, four, cancelled, 'r9'), /PAYMENT_FILE_NOT_FOUND/);
    // Another agency's payment is not found through this one.
    const both = new PlatformService(platform, [one, four], files);
    await assert.rejects(both.paymentFile(me, one, withFile, 'r9'), /PAYMENT_FILE_NOT_FOUND/);
    assert.deepEqual(
      (await service.audit(someone, { agencyId: four, page: 1 }, 'r')).items.map(
        (item) => item.action,
      ),
      ['payment.file_opened'],
    );
    // The access log says whose receipt it was, and that look is kept as well.
    const seen = async () =>
      (await service.audit(someone, { agencyId: four, kind: 'seen', page: 1 }, 'r')).items;
    assert.equal((await seen()).at(-1)!.client!.name, 'Secret Name');
    assert.deepEqual(
      (await seen()).map((item) => item.action),
      ['clients.viewed', 'payment.file_opened'],
    );
  });

  await t.test(
    '30 % of the agreed fee falls due as the client pays, and is set against what the agency paid us',
    async () => {
      const five = randomUUID();
      await owner.query(
        `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency five')`,
        [five, `five-${tag}`, `five-${tag}.localhost`],
      );
      const groom = await client(five, 10000, 0, false, false); // came through an enquiry
      const bride = await client(five, 3000, null, false, false); // entered by the office
      const service = new PlatformService(platform, [five], files);
      const agree = (stage: string, amount: number) =>
        owner.query(
          `INSERT INTO matrimony.client_agreements(agency_id,profile_id,stage,amount,set_by) VALUES ($1,$2,$3,$4,$5)`,
          [five, groom.profile, stage, amount, groom.agent],
        );
      const figures = async () => {
        const { standing } = await service.agency(five, {});
        return [standing.agreed, standing.share, standing.toCome, standing.leadsMatched];
      };
      // No fee agreed yet: only what was paid is known.
      assert.deepEqual(await figures(), [13000, 3900, 0, 0]);
      // The parts before and after a match are pieces of the total, never added to it.
      await agree('registration', 40000);
      await agree('success', 60000);
      await agree('total', 100000);
      // The fees are the base of the share: 30 % of them is what is due and what is to come.
      assert.deepEqual(await figures(), [103000, 3900, 27000, 0]);
      const listed = await service.clients(five, { filter: 'all', page: 1 });
      assert.deepEqual(
        listed.items.map((item) => [item.paid, item.fee] as const).sort((a, b) => a[0] - b[0]),
        [
          [3000, null],
          [10000, 100000],
        ],
      );
      const interest = randomUUID();
      await owner.query(
        `INSERT INTO matrimony.interests(agency_id,id,sender_profile_id,recipient_profile_id,initiated_by_account_id,status,responded_at,responded_by_account_id)
       VALUES ($1,$2,$3,$4,$5,'accepted',now(),$5)`,
        [five, interest, groom.profile, bride.profile, groom.agent],
      );
      await owner.query(
        `INSERT INTO matrimony.couple_matches(agency_id,interest_id,profile_a,profile_b,matched_by)
       VALUES ($1,$2,$3,$4,$5)`,
        [five, interest, groom.profile, bride.profile, groom.agent],
      );
      // A match changes nothing about the money.
      assert.deepEqual(await figures(), [103000, 3900, 27000, 1]);
      assert.equal((await service.clients(five, { filter: 'matched', page: 1 })).total, 2);

      const me = { id: operatorId, email: 'x', displayName: 'Owner' };
      const paidOn = `${month}-01`;
      const input = { paidOn, method: 'bank' as const, reference: 'TRX 1', note: null };
      await service.addSettlement(me, five, { ...input, amount: 1200 }, 'r1');
      const dues = await service.addSettlement(me, five, { ...input, amount: 500 }, 'r2');
      assert.deepEqual([dues.share, dues.received, dues.outstanding], [3900, 1700, 2200]);
      const wrong = dues.settlements.find((row) => row.amount === 500)!;
      const after = await service.cancelSettlement(me, five, wrong.id, 'Typed twice', 'r3');
      assert.deepEqual(
        [after.received, after.outstanding, after.settlements.length],
        [1200, 2700, 2],
      );
      await assert.rejects(
        service.cancelSettlement(me, five, wrong.id, 'Typed twice', 'r4'),
        /SETTLEMENT_NOT_FOUND/,
      );
      assert.equal((await service.agency(five, {})).month.received, 1200);
      // Another agency's line is not reached through this one.
      const both = new PlatformService(platform, [one, five], files);
      const kept = after.settlements.find((row) => !row.cancelled)!;
      await assert.rejects(
        both.cancelSettlement(me, one, kept.id, 'Typed twice', 'r5'),
        /SETTLEMENT_NOT_FOUND/,
      );
      assert.deepEqual(
        (await service.audit(someone, { agencyId: five, page: 1 }, 'r')).items.map(
          (item) => item.action,
        ),
        ['settlement.cancelled', 'settlement.recorded', 'settlement.recorded'],
      );
      // The agency itself sees none of it.
      assert.equal(
        (
          await db.transaction(five, (tx) =>
            tx.query('SELECT 1 FROM matrimony.platform_settlements'),
          )
        ).rowCount,
        0,
      );

      // Closed: what they still had to pay is not expected any more, what they paid stays ours.
      await owner.query(`UPDATE matrimony.member_profiles SET status='closed' WHERE id=$1`, [
        groom.profile,
      ]);
      assert.deepEqual((await figures()).slice(0, 3), [13000, 3900, 0]);
      // A cancelled payment goes out of the share again.
      await owner.query(
        `UPDATE matrimony.client_payments SET voided_at=now(), voided_by=$2, void_reason='Paid back' WHERE profile_id=$1`,
        [groom.profile, groom.agent],
      );
      assert.equal((await service.dues(five)).outstanding, -300);
    },
  );

  await t.test(
    'the staff log: who did what, about whom by member ID, and only what is asked',
    async () => {
      const six = randomUUID();
      await owner.query(
        `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency six')`,
        [six, `six-${tag}`, `six-${tag}.localhost`],
      );
      const { profile, agent } = await client(six, 100, 0);
      const other = await client(six, 100, null);
      const payment = (
        await owner.query<{ id: string }>(
          `SELECT id FROM matrimony.client_payments WHERE agency_id=$1 AND profile_id=$2`,
          [six, profile],
        )
      ).rows[0]!.id;
      const did = (actorId: string | null, type: string, subjectId: string, daysAgo: number) =>
        owner.query(
          `INSERT INTO matrimony.event_outbox(agency_id,id,event,created_at) VALUES ($1,$2,$3,now() - make_interval(days => $4))`,
          [
            six,
            randomUUID(),
            JSON.stringify({ type, actorId, subjectId, occurredAt: new Date().toISOString() }),
            daysAgo,
          ],
        );
      await did(agent, 'payment.confirmed', payment, 0);
      await did(other.agent, 'candidates.released', profile, 1);
      await did(null, 'lead.created', profile, 2);
      await did(agent, 'auth.login', agent, 0);
      const service = new PlatformService(platform, [six], files);
      const list = async (query: Partial<Parameters<typeof service.activity>[1]> = {}) =>
        (await service.activity(six, { who: 'staff', page: 1, ...query })).items;
      const code = (await service.clients(six, { filter: 'all', page: 1 })).items.find(
        (item) => item.id === profile,
      )!.memberCode;
      assert.deepEqual(
        (await list()).map((item) => [item.type, item.actor?.id, item.clients[0]?.memberCode]),
        [
          ['payment.confirmed', agent, code],
          ['candidates.released', other.agent, code],
        ],
      );
      assert.equal((await list({ who: 'everyone' })).length, 3);
      assert.equal((await list({ who: 'admin' })).length, 0);
      assert.equal((await list({ staffId: other.agent })).length, 1);
      assert.equal((await list({ group: 'signins' })).length, 1);
      const today = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
      assert.equal((await list({ from: today, to: today })).length, 1);
      assert.ok(
        (await list()).every((item) => item.clients[0]!.name === 'Secret Name' && !item.subject),
      );
      // An erased client keeps only the member ID.
      await owner.query(`UPDATE matrimony.member_profiles SET erased_at=now() WHERE id=$1`, [
        profile,
      ]);
      assert.deepEqual((await list())[0]!.clients, [
        { memberCode: code, name: null, phone: null, email: null },
      ]);
    },
  );

  await t.test('who looks after which client, and the step each one stands at', async () => {
    const seven = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency seven')`,
      [seven, `seven-${tag}`, `seven-${tag}.localhost`],
    );
    const first = await client(seven, 100, null, false, false); // in the search, first payment not asked yet
    const second = await client(seven, 100, null); // matched, no after-match fee
    const third = await client(seven, 100, null, false, false);
    const set = (sql: string, params: unknown[]) =>
      owner.query(`UPDATE matrimony.member_profiles SET ${sql} WHERE id = $1`, params);
    await set('assigned_agent_id = $2', [second.profile, first.agent]);
    await set(`assigned_agent_id = NULL, status = 'paused'`, [third.profile]);
    const service = new PlatformService(platform, [seven], files);

    const team = await service.staff(seven);
    const person = (id: string) => team.staff.find((item) => item.id === id)!;
    assert.deepEqual(person(first.agent).steps, [
      { step: 'payment', total: 1, waiting: 1 },
      { step: 'matched', total: 1, waiting: 0 },
    ]);
    assert.equal(person(first.agent).clients, 2);
    assert.deepEqual([person(second.agent).clients, person(second.agent).steps], [0, []]);
    assert.deepEqual(team.unassigned, {
      clients: 1,
      steps: [{ step: 'paused', total: 1, waiting: 0 }],
    });

    const list = async (query: Partial<Parameters<typeof service.clients>[1]> = {}) => {
      const found = await service.clients(seven, { filter: 'all', page: 1, ...query });
      assert.equal(found.total, found.items.length);
      return found.items.map((item) => [item.id, item.agent?.id ?? null, item.step.step]).sort();
    };
    const rows = {
      first: [first.profile, first.agent, 'payment'],
      second: [second.profile, first.agent, 'matched'],
      third: [third.profile, null, 'paused'],
    };
    assert.deepEqual(await list(), [rows.first, rows.second, rows.third].sort());
    assert.deepEqual(await list({ agent: first.agent }), [rows.first, rows.second].sort());
    assert.deepEqual(await list({ agent: 'none' }), [rows.third]);
    assert.deepEqual(await list({ step: 'payment' }), [rows.first]);
    // The agency's turn to act, as many as its team's counts say.
    assert.deepEqual(await list({ filter: 'waiting' }), [rows.first]);
    assert.deepEqual(await list({ filter: 'waiting', step: 'matched' }), []);
    assert.deepEqual(await list({ agent: first.agent, step: 'paused' }), []);
    assert.ok(!JSON.stringify([team, await list()]).includes('Secret Name'));
  });

  await t.test('what may make our share smaller is found, once each', async () => {
    const eight = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency eight')`,
      [eight, `eight-${tag}`, `eight-${tag}.localhost`],
    );
    const service = new PlatformService(platform, [eight], files);
    const me = { id: operatorId, email: 'a@b.test', displayName: 'Owner' };
    const matched = await client(eight, 100, null); // matched, no fee written
    const open = await client(eight, 5000, null, false, false);
    const fee = (amount: number) =>
      owner.query(
        `INSERT INTO matrimony.client_agreements(agency_id,profile_id,stage,amount,set_by)
         VALUES ($1,$2,'total',$3,$4)
         ON CONFLICT (agency_id,profile_id,stage) DO UPDATE SET amount=EXCLUDED.amount,set_by=EXCLUDED.set_by`,
        [eight, open.profile, amount, open.agent],
      );
    for (const amount of [50000, 50000, 60000, 40000]) await fee(amount);
    const found = async () => {
      const { items } = await service.checks(me, 'r');
      for (const item of items)
        assert.equal(item.client?.name, item.kind === 'agent_no_money' ? undefined : 'Secret Name');
      return items
        .map((c) => [c.kind, c.before, c.after, c.reason, c.clients] as const)
        .sort((a, b) => a[0].localeCompare(b[0]));
    };
    const always = [
      ['fee_lowered', 60000, 40000, null, null],
      ['matched_no_fee', null, null, null, null],
    ];
    assert.deepEqual(await found(), always);

    await owner.query(
      `UPDATE matrimony.client_payments SET voided_at=now(),voided_by=$2,void_reason='Typed twice' WHERE profile_id=$1`,
      [open.profile, open.agent],
    );
    // Both agents and both clients have been there for long; the matched one's payment is new, the other's is void.
    await owner.query(
      `UPDATE matrimony.accounts SET created_at=now()-interval '90 days' WHERE agency_id=$1`,
      [eight],
    );
    await owner.query(
      `UPDATE matrimony.member_profiles SET created_at=now()-interval '90 days' WHERE agency_id=$1`,
      [eight],
    );
    assert.deepEqual(await found(), [
      ['agent_no_money', null, null, null, 1],
      ...always,
      ['payment_cancelled', 5000, null, 'Typed twice', null],
    ]);
    const looks = await service.audit(someone, { agencyId: eight, kind: 'clients', page: 1 }, 'r');
    assert.equal(looks.items.length, 1, 'the checks name clients, so a look at them is kept');
    // The statement leaves the cancelled payment out and closes at what the account says is owed.
    const statement = await service.statement(eight, {});
    assert.deepEqual([statement.collected, statement.share], [100, 30]);
    assert.equal(statement.closing, (await service.dues(eight)).outstanding);
    // The agency itself can neither add to the changes nor take one away.
    for (const sql of [
      'DELETE FROM matrimony.client_fee_changes',
      'UPDATE matrimony.client_fee_changes SET new_amount=1',
    ])
      await assert.rejects(
        db.transaction(eight, (tx) => tx.query(sql)),
        /permission denied/,
      );
    const elsewhere = await db.readOnly(one, (tx) =>
      tx.query('SELECT id FROM matrimony.client_fee_changes'),
    );
    assert.equal(elsewhere.rowCount, 0);
    assert.ok(matched.profile);
  });

  await t.test('who opened a list is kept, once for looks close together', async () => {
    const nine = randomUUID();
    await owner.query(
      `INSERT INTO matrimony.agencies(id,slug,hostname,name) VALUES ($1,$2,$3,'Agency nine')`,
      [nine, `nine-${tag}`, `nine-${tag}.localhost`],
    );
    const service = new PlatformService(platform, [nine], files);
    const me = { id: operatorId, email: 'a@b.test', displayName: 'Owner' };
    for (const [list, searched] of [
      ['clients', false],
      ['clients', false],
      ['clients', true],
      ['leads', false],
    ] as const)
      await service.listViewed(me, nine, list, searched, 'r');
    const log = async (kind?: 'seen' | 'clients' | 'receipts', who?: string) =>
      (await service.audit(someone, { agencyId: nine, kind, operatorId: who, page: 1 }, 'r')).items
        .map((item) => `${item.action} ${item.searched}`)
        .sort();
    const clients = ['clients.viewed false', 'clients.viewed true'];
    assert.deepEqual(await log('seen'), [...clients, 'leads.viewed false']);
    assert.deepEqual(await log('clients', operatorId), clients);
    assert.deepEqual(await log('receipts'), []);
    assert.deepEqual(await log('seen', randomUUID()), []);
    assert.deepEqual(await log(), [], 'what was done stays free of looks');
    assert.ok(
      (await service.audit(someone, { page: 1 }, 'r')).operators.some((o) => o.id === operatorId),
    );
    await assert.rejects(service.listViewed(me, one, 'leads', false, 'r'), /AGENCY_NOT_FOUND/);
  });

  await t.test("an agency's own transaction reaches none of it", async () => {
    const inAgency = (sql: string, params: unknown[] = []) =>
      db.transaction(one, (tx) => tx.query(sql, params));
    assert.equal((await inAgency('SELECT * FROM matrimony.platform_operators')).rowCount, 0);
    assert.equal((await inAgency('SELECT * FROM matrimony.platform_audit')).rowCount, 0);
    await assert.rejects(
      inAgency(`UPDATE matrimony.agencies SET status='suspended' WHERE id=$1`, [one]),
      /only the platform/,
    );
    await assert.rejects(
      inAgency(`UPDATE matrimony.agencies SET chat_enabled=false WHERE id=$1`, [one]),
      /only the platform/,
    );
    await assert.rejects(
      inAgency(
        `INSERT INTO matrimony.platform_audit(operator_id,action,request_id) VALUES ($1,'agency.suspended','x')`,
        [operatorId],
      ),
      /row-level security/,
    );
  });

  await t.test(
    'the panel itself cannot add people, rewrite the log, or write or cross while reading',
    async () => {
      const inPlatform = (sql: string) => db.platform((tx) => tx.query(sql));
      await assert.rejects(
        inPlatform(
          `INSERT INTO matrimony.platform_operators(email,display_name,password_hash) VALUES ('a@b.c','A','x')`,
        ),
        /permission denied/,
      );
      await assert.rejects(
        inPlatform(`UPDATE matrimony.platform_operators SET status='active'`),
        /permission denied/,
      );
      await assert.rejects(inPlatform('DELETE FROM matrimony.platform_audit'), /permission denied/);
      await assert.rejects(
        inPlatform(`UPDATE matrimony.platform_audit SET detail='{}'`),
        /permission denied/,
      );
      // A platform transaction with no agency sees no agency's rows.
      assert.equal((await inPlatform('SELECT id FROM matrimony.member_profiles')).rowCount, 0);
      const reading = await db.readOnly(one, (tx) =>
        tx.query('SELECT DISTINCT agency_id FROM matrimony.member_profiles'),
      );
      assert.deepEqual(reading.rows, [{ agency_id: one }]);
      await assert.rejects(
        db.readOnly(one, (tx) =>
          tx.query(`UPDATE matrimony.agencies SET settings='{}' WHERE id=$1`, [one]),
        ),
        /read-only transaction/,
      );
    },
  );

  await t.test('a sign-in is kept in the log', async () => {
    await platform.signedIn(operatorId, 'r');
    const { rows } = await owner.query(
      `SELECT last_sign_in_at IS NOT NULL AS known FROM matrimony.platform_operators WHERE id=$1`,
      [operatorId],
    );
    assert.deepEqual(rows, [{ known: true }]);
    assert.equal(
      (await service.audit(someone, { page: 1 }, 'r')).items[0]!.action,
      'auth.signed_in',
    );
  });
});
