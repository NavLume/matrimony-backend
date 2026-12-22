import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskContacts } from '../src/bo/chat.js';
import { ChatService } from '../src/service/chat-service.js';
import type { ChatUnit } from '../src/db/service/chat-db-service.js';
import type { ConversationRow } from '../src/db/raw/repository/chat-repository.js';
import { AppError } from '../src/exception/app-error.js';
import { agency } from './fixtures.js';

const code = (status: number, name: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === name;

await test('phone numbers, emails and links are hidden, in Latin and Bengali digits', () => {
  assert.deepEqual(maskContacts('Hello, how are you?'), {
    body: 'Hello, how are you?',
    masked: false,
  });
  assert.equal(maskContacts('call 01712345678 now').body, 'call [hidden] now');
  assert.equal(maskContacts('call +880 1712-345 678 now').body, 'call [hidden] now');
  assert.equal(maskContacts('ফোন ০১৭১২৩৪৫৬৭৮ এ').body, 'ফোন [hidden] এ');
  assert.equal(
    maskContacts('mail me: a.b+c@example.co.uk please').body,
    'mail me: [hidden] please',
  );
  assert.equal(
    maskContacts('see https://wa.me/8801712345678 and www.example.com').body,
    'see [hidden] and [hidden]',
  );
  // Small numbers (an age, a year, a height) are not phone numbers.
  assert.equal(maskContacts('I am 28, born 1998, 5 feet 6').masked, false);
});

const A = '11111111-1111-4111-8111-aaaaaaaaaaaa';
const B = '22222222-2222-4222-8222-bbbbbbbbbbbb';
const ACCOUNT_A = '33333333-3333-4333-8333-aaaaaaaaaaaa';
const ACCOUNT_B = '44444444-4444-4444-8444-bbbbbbbbbbbb';
const profile = (id: string, owner: string | null, status = 'active') => ({
  id,
  memberCode: id === A ? 'M1' : 'M2',
  fullName: id === A ? 'Rahim' : 'Nusrat',
  status,
  ownerAccountId: owner,
  assignedAgentId: null,
});

function fixture(
  options: {
    aStatus?: string;
    bStatus?: string;
    bOwner?: string | null;
    enabled?: boolean;
    matched?: boolean;
  } = {},
) {
  const store = new Map<string, ConversationRow>();
  const sent: string[] = [];
  const notices: string[] = [];
  const profiles = new Map([
    [A, profile(A, ACCOUNT_A, options.aStatus ?? 'active')],
    [
      B,
      profile(
        B,
        options.bOwner === undefined ? ACCOUNT_B : options.bOwner,
        options.bStatus ?? 'active',
      ),
    ],
  ]);
  const unit = {
    chatEnabled: async () => options.enabled ?? true,
    ownProfile: async (_a: string, account: string) =>
      [...profiles.values()].find((p) => p.ownerAccountId === account) ?? null,
    profileById: async (_a: string, id: string) => profiles.get(id) ?? null,
    interest: async () => ({
      id: 'i1',
      status: 'accepted',
      senderProfileId: A,
      recipientProfileId: B,
    }),
    interestMatched: async () => options.matched ?? false,
    byInterest: async () => store.get('c1') ?? null,
    byId: async (_a: string, id: string) => store.get(id) ?? null,
    insertConversation: async (_a: string, i: { id: string; requestedBy: string }) => {
      store.set('c1', {
        id: 'c1',
        interestId: 'i1',
        profileA: A,
        profileB: B,
        requestedBy: i.requestedBy,
        status: 'requested',
        endReason: null,
        requestedAt: 'x',
        acceptedAt: null,
        endedAt: null,
        lastMessageAt: null,
        matched: options.matched ?? false,
      });
    },
    activate: async (_a: string, id: string) => {
      // the fake stores its one conversation as c1, whatever id the service generated
      (store.get(id) ?? store.get('c1')!).status = 'active';
    },
    end: async (_a: string, id: string, reason: ConversationRow['endReason']) => {
      Object.assign(store.get(id)!, { status: 'ended', endReason: reason });
    },
    reopen: async (_a: string, id: string, by: string) => {
      Object.assign(store.get(id)!, { status: 'requested', endReason: null, requestedBy: by });
    },
    listFor: async (_a: string, me: string) =>
      [...store.values()].map((c) => ({
        ...c,
        other: {
          ...profiles.get(c.profileA === me ? c.profileB : c.profileA)!,
          profileId: c.profileA === me ? c.profileB : c.profileA,
        },
        unread: 0,
        preview: null,
      })),
    unreadFrom: async () => 0,
    insertMessage: async (_a: string, m: { body: string }) => {
      sent.push(m.body);
    },
    markRead: async () => {},
    notify: async (_a: string, account: string, template: string) => {
      notices.push(`${template}:${account}`);
    },
    openReport: async () => null,
    appendEvent: async () => {},
  } as unknown as ChatUnit;
  const service = new ChatService({ inTransaction: async (_a, work) => work(unit) });
  return { service, sent, notices, store };
}
const rahim = { agencyId: agency, accountId: ACCOUNT_A, role: 'member' as const };
const nusrat = { agencyId: agency, accountId: ACCOUNT_B, role: 'member' as const };

await test('connected clients chat at once: nobody asks and nobody answers', async () => {
  const f = fixture();
  const opened = await f.service.request(rahim, 'i1', 'c');
  assert.equal(opened.status, 'active');
  assert.equal(opened.canSend, true);
  assert.deepEqual(f.notices, []);
  await assert.rejects(f.service.respond(nusrat, 'c1', true, 'c'), code(409, 'CHAT_NOT_PENDING'));
  // The other person opening the same chat changes nothing.
  assert.equal((await f.service.request(nusrat, 'i1', 'c')).status, 'active');
  assert.equal((await f.service.send(nusrat, 'c1', 'hello')).mine, true);
});

await test('a chat names the other person, as their page does once connected', async () => {
  const f = fixture();
  await f.service.request(rahim, 'i1', 'c');
  const { items } = await f.service.list(rahim);
  assert.equal(items[0]!.other.fullName, 'Nusrat');
});

await test('a message is stored with contacts hidden, and refused when the chat is not usable', async () => {
  const f = fixture();
  await f.service.request(rahim, 'i1', 'c');
  const message = await f.service.send(rahim, 'c1', 'my number is 01712345678');
  assert.equal(message.masked, true);
  assert.deepEqual(f.sent, ['my number is [hidden]']);
  f.store.get('c1')!.status = 'ended';
  await assert.rejects(f.service.send(rahim, 'c1', 'hello'), code(409, 'CHAT_NOT_ACTIVE'));
  const g = fixture({ bStatus: 'paused' });
  await assert.rejects(g.service.request(rahim, 'i1', 'c'), code(409, 'CHAT_NOT_AVAILABLE'));
});

await test('a client with no login, or an agency with chat off, cannot chat', async () => {
  await assert.rejects(
    fixture({ bOwner: null }).service.request(rahim, 'i1', 'c'),
    code(409, 'CHAT_NOT_AVAILABLE'),
  );
  await assert.rejects(
    fixture({ enabled: false }).service.request(rahim, 'i1', 'c'),
    code(409, 'CHAT_DISABLED'),
  );
});

await test('after a chat is ended by a member, asking again needs a yes; a blocked chat cannot be asked for again', async () => {
  const f = fixture();
  await f.service.request(rahim, 'i1', 'c');
  await f.service.end(nusrat, 'c1', false, 'c');
  assert.equal(f.store.get('c1')!.endReason, 'ended_by_member');
  assert.equal((await f.service.request(rahim, 'i1', 'c')).status, 'requested');
  assert.deepEqual(f.notices, [`chat.requested:${ACCOUNT_B}`]);
  await f.service.respond(nusrat, 'c1', false, 'c');
  assert.equal(f.store.get('c1')!.endReason, 'declined');
  assert.equal((await f.service.request(rahim, 'i1', 'c')).status, 'requested');
  await f.service.respond(nusrat, 'c1', true, 'c');
  await f.service.end(nusrat, 'c1', true, 'c');
  await assert.rejects(f.service.request(rahim, 'i1', 'c'), code(409, 'CHAT_NOT_ALLOWED'));
});

await test('staff cannot read a conversation that was not reported; there is no way to invite an agent in', async () => {
  const f = fixture();
  await f.service.request(rahim, 'i1', 'c');
  const staff = {
    agencyId: agency,
    accountId: '55555555-5555-4555-8555-cccccccccccc',
    role: 'admin' as const,
  };
  await assert.rejects(
    f.service.staffMessages(staff, 'c1', undefined, 'c'),
    code(403, 'CHAT_NOT_SHARED'),
  );
  await assert.rejects(f.service.list(staff), code(403, 'ROLE_FORBIDDEN'));
  // The invitation of an agent into a chat no longer exists.
  assert.equal('invite' in f.service, false);
  assert.equal('uninvite' in f.service, false);
});

await test('a chat that ended only because a profile was unavailable continues when both are back', async () => {
  const f = fixture();
  await f.service.request(rahim, 'i1', 'c');
  Object.assign(f.store.get('c1')!, { status: 'ended', endReason: 'profile_unavailable' });
  const back = await f.service.request(rahim, 'i1', 'c');
  assert.equal(back.status, 'active');
  assert.deepEqual(f.notices, []);
});

await test('a matched couple keep their chat; a matched client cannot chat with anyone else', async () => {
  const couple = fixture({ aStatus: 'matched', bStatus: 'matched', matched: true });
  const opened = await couple.service.request(rahim, 'i1', 'c');
  assert.equal(opened.canSend, true);
  assert.equal((await couple.service.send(nusrat, 'c1', 'hello')).mine, true);

  const someoneElse = fixture({ aStatus: 'matched', bStatus: 'active', matched: false });
  await assert.rejects(
    someoneElse.service.request(rahim, 'i1', 'c'),
    code(409, 'PROFILE_NOT_PUBLISHED'),
  );
  const undone = fixture({ aStatus: 'matched', bStatus: 'matched', matched: false });
  await assert.rejects(
    undone.service.request(rahim, 'i1', 'c'),
    code(409, 'PROFILE_NOT_PUBLISHED'),
  );
});
