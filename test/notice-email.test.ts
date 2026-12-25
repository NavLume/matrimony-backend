import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import { gather, NOTICE_KINDS, type NoticeLine } from '../src/bo/notice-email.js';
import type { MailMessage } from '../src/mail/mailer.js';
import { noticeEmail } from '../src/mail/notice-email.js';
import { NoticeEmailProcess } from '../src/process/notice-email-process.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const line = (template: string, what: string | null = null): NoticeLine => ({ template, what });

function fixture(
  options: {
    waiting?: string[];
    lines?: NoticeLine[];
    sentToday?: number;
    limit?: number;
    isTest?: boolean;
    failSend?: boolean;
  } = {},
) {
  const mails: MailMessage[] = [];
  const sent: { account: string; kinds: readonly string[] }[] = [];
  const failed: { account: string; ids: readonly string[] }[] = [];
  const claimed: string[] = [];
  const process = new NoticeEmailProcess(
    {
      waiting: async () => options.waiting ?? ['a'],
      sentToday: async () => options.sentToday ?? 0,
      claim: async (_agency, account) => {
        claimed.push(account);
        const lines = options.lines ?? [line('interest.received')];
        return lines.length === 0
          ? null
          : { email: `${account}@mail.test`, locale: 'en', ids: ['n1'], lines };
      },
      sent: async (_agency, account, kinds) => void sent.push({ account, kinds }),
      failed: async (_agency, account, _kinds, ids) => void failed.push({ account, ids }),
    },
    {
      send: async (message) => {
        if (options.failSend) throw new Error('mail service down');
        mails.push(message);
      },
    },
    async () => ({
      name: 'Marriage Solution BD',
      hostname: 'msbd.example.test',
      isTest: options.isTest ?? false,
    }),
    (hostname) => `https://${hostname}`,
    pino({ level: 'silent' }),
    options.limit ?? 150,
  );
  return { process, mails, sent, failed, claimed };
}

await test('only the chosen kinds are emailed, and lines of one kind are counted together', () => {
  assert.deepEqual(
    gather([
      line('payment.claim_confirmed'),
      line('client.update', 'payment_requested'),
      line('client.update', 'photo_added'),
      line('chat.message'),
      line('candidates.released'),
      line('client.update', 'payment_recorded'),
    ]),
    [
      { kind: 'matches_ready', count: 1 },
      { kind: 'payment_asked', count: 1 },
      { kind: 'payment_confirmed', count: 2 },
    ],
  );
});

await test('one kind opens its own page; several open the inbox and are listed', () => {
  const base = { to: 'x@mail.test', agencyName: 'MSBD', origin: 'https://msbd.example.test' };
  const one = noticeEmail({
    ...base,
    locale: 'en',
    items: [{ kind: 'proposal_received', count: 1 }],
  });
  assert.equal(one.subject, 'MSBD: You have received a proposal');
  assert.match(one.text, /https:\/\/msbd\.example\.test\/en\/matches\?tab=proposals$/);
  assert.match(one.html!, /You have received a proposal/);

  const many = noticeEmail({
    ...base,
    locale: 'bn',
    items: [
      { kind: 'lead_new', count: 3 },
      { kind: 'receipt_waiting', count: 1 },
    ],
  });
  assert.equal(many.subject, 'MSBD: আপনার জন্য নতুন খবর আছে');
  assert.match(many.text, /ওয়েবসাইট থেকে নতুন অনুসন্ধান এসেছে \(৩\)/);
  assert.match(many.text, /\/bn\/inbox$/);
});

await test('every kind has words in both languages', () => {
  for (const kind of NOTICE_KINDS)
    for (const locale of ['bn', 'en'] as const) {
      const mail = noticeEmail({
        to: 'x@mail.test',
        agencyName: 'MSBD',
        origin: 'https://x.test',
        locale,
        items: [{ kind, count: 1 }],
      });
      assert.ok(mail.subject.length > 'MSBD: '.length, `${kind} ${locale}`);
    }
});

await test('a person with something waiting gets one email, and it is counted', async () => {
  const f = fixture({ lines: [line('interest.received'), line('candidates.released')] });
  assert.equal(await f.process.round(AGENCY), 1);
  assert.equal(f.mails.length, 1);
  assert.equal(f.mails[0]!.to, 'a@mail.test');
  assert.deepEqual(f.sent, [{ account: 'a', kinds: ['matches_ready', 'proposal_received'] }]);
});

await test('the daily limit stops the round before anything more is taken', async () => {
  const f = fixture({ waiting: ['a', 'b', 'c'], sentToday: 148 });
  assert.equal(await f.process.round(AGENCY), 2);
  assert.deepEqual(f.claimed, ['a', 'b']);
});

await test('the test agency, and a limit of 0, send nothing and take nothing', async () => {
  for (const options of [{ isTest: true }, { limit: 0 }]) {
    const f = fixture(options);
    assert.equal(await f.process.round(AGENCY), 0);
    assert.deepEqual(f.claimed, []);
  }
});

await test('an email that fails gives its lines back, and the next person is still served', async () => {
  const f = fixture({ waiting: ['a', 'b'], failSend: true });
  assert.equal(await f.process.round(AGENCY), 0);
  assert.deepEqual(
    f.failed.map((entry) => entry.account),
    ['a', 'b'],
  );
  assert.deepEqual(f.failed[0]!.ids, ['n1']);
  assert.deepEqual(f.sent, []);
});

await test('lines read meanwhile send nothing', async () => {
  const f = fixture({ lines: [] });
  assert.equal(await f.process.round(AGENCY), 0);
  assert.equal(f.mails.length, 0);
});
