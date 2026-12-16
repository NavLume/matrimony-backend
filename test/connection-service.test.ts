import { respondSchema } from '../src/bo/connection.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectionRecord, ProfileLite } from '../src/bo/connection.js';
import type { ConnectionUnit } from '../src/db/service/connection-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { ConnectionService } from '../src/service/connection-service.js';
import type { ProfileActor } from '../src/service/profile-service.js';

const agencyId = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Two members who run their own profiles, one assisted client with an agent, and one with no agent.
const ACCOUNT = {
  me: id(101),
  them: id(102),
  agent: id(103),
  admin: id(104),
  stranger: id(105),
  managedOwner: id(107),
  xOwner: id(108),
  yOwner: id(109),
  xAgent: id(110),
  yAgent: id(111),
};
const PROFILE = {
  me: id(1),
  them: id(2),
  assisted: id(3),
  orphan: id(4),
  paused: id(5),
  managed: id(6),
  x: id(7),
  y: id(8),
};
const profiles: ProfileLite[] = [
  {
    id: PROFILE.me,
    status: 'active',
    serviceMode: 'self_service',
    ownerId: ACCOUNT.me,
    assignedAgentId: null,
  },
  {
    id: PROFILE.them,
    status: 'active',
    serviceMode: 'self_service',
    ownerId: ACCOUNT.them,
    assignedAgentId: null,
  },
  {
    id: PROFILE.assisted,
    status: 'active',
    serviceMode: 'assisted',
    ownerId: null,
    assignedAgentId: ACCOUNT.agent,
  },
  {
    id: PROFILE.orphan,
    status: 'active',
    serviceMode: 'assisted',
    ownerId: null,
    assignedAgentId: null,
  },
  {
    id: PROFILE.managed,
    status: 'active',
    serviceMode: 'self_service',
    ownerId: ACCOUNT.managedOwner,
    assignedAgentId: ACCOUNT.agent,
  },
  {
    id: PROFILE.paused,
    status: 'paused',
    serviceMode: 'self_service',
    ownerId: id(106),
    assignedAgentId: null,
  },
];
// Two members who run their own profiles, each looked after by a different agent.
profiles.push(
  {
    id: PROFILE.x,
    status: 'active',
    serviceMode: 'self_service',
    ownerId: ACCOUNT.xOwner,
    assignedAgentId: ACCOUNT.xAgent,
  },
  {
    id: PROFILE.y,
    status: 'active',
    serviceMode: 'self_service',
    ownerId: ACCOUNT.yOwner,
    assignedAgentId: ACCOUNT.yAgent,
  },
);
const actorOf = (accountId: string, role: ProfileActor['role']): ProfileActor => ({
  agencyId,
  accountId,
  role,
});
const me = actorOf(ACCOUNT.me, 'member');
const them = actorOf(ACCOUNT.them, 'member');
const agent = actorOf(ACCOUNT.agent, 'agent');
const admin = actorOf(ACCOUNT.admin, 'admin');
const stranger = actorOf(ACCOUNT.stranger, 'agent');

type Notice = { to: string; kind: string; forProfile: string; about: string };

/** An in-memory unit: who is in whose window, the connections, what was told to whom, and the events. */
function fake(window: [string, string][] = [[PROFILE.me, PROFILE.them]]) {
  const connections = new Map<
    string,
    ConnectionRecord & {
      by: string;
      note: string | null;
      reminders: number;
      due?: boolean;
      fromVia?: boolean;
    }
  >();
  const notices: Notice[] = [];
  const reasons: (string | null | undefined)[] = [];
  const unread: { value: number; calls: unknown[][] } = { value: 3, calls: [] };
  const events: string[] = [];
  let counter = 0;
  const own = (accountId: string) => profiles.find((p) => p.ownerId === accountId);
  const unit = {
    guardianAccount: async () => null,
    ownProfile: async (_a: string, accountId: string) => {
      const p = own(accountId);
      return p ? { id: p.id, status: p.status } : null;
    },
    settings: async () => null,
    lockProfiles: async (_a: string, ids: readonly string[]) =>
      profiles.filter((p) => ids.includes(p.id)),
    readProfiles: async (_a: string, ids: readonly string[]) =>
      profiles.filter((p) => ids.includes(p.id)),
    released: async (_a: string, client: string, candidate: string) =>
      window.some(([c, k]) => c === client && k === candidate) &&
      profiles.find((p) => p.id === candidate)?.status === 'active',
    pair: async (_a: string, x: string, y: string) =>
      [...connections.values()].find(
        (c) =>
          (c.fromProfileId === x && c.toProfileId === y) ||
          (c.fromProfileId === y && c.toProfileId === x),
      ) ?? null,
    byId: async (_a: string, connectionId: string) => connections.get(connectionId) ?? null,
    insert: async (
      _a: string,
      from: string,
      to: string,
      by: string,
      status: 'in_review' | 'pending',
      note: string | null,
      viaAdviser = false,
    ) => {
      counter += 1;
      const cid = id(1000 + counter);
      connections.set(cid, {
        id: cid,
        fromProfileId: from,
        toProfileId: to,
        status,
        fromShared: false,
        toShared: false,
        by,
        note,
        reminders: 0,
        fromVia: viaAdviser,
      });
      return cid;
    },
    repend: async (
      _a: string,
      cid: string,
      from: string,
      to: string,
      by: string,
      status: 'in_review' | 'pending',
      note: string | null,
    ) => {
      const c = connections.get(cid);
      if (!c || c.status !== 'withdrawn') return false;
      Object.assign(c, {
        fromProfileId: from,
        toProfileId: to,
        status,
        fromShared: false,
        toShared: false,
        by,
        note,
        reminders: 0,
      });
      return true;
    },
    reviewDecide: async (_a: string, cid: string, approve: boolean) => {
      const c = connections.get(cid);
      if (!c || c.status !== 'in_review') return false;
      c.status = approve ? 'pending' : 'declined';
      return true;
    },
    reopen: async (_a: string, cid: string) => {
      const c = connections.get(cid);
      if (!c || c.status !== 'declined') return false;
      c.status = 'withdrawn';
      return true;
    },
    admins: async () => [ACCOUNT.admin],
    reviewQueue: async (_a: string, reader: { accountId: string; isAdmin: boolean }) =>
      [...connections.values()]
        .filter((c) => c.status === 'in_review')
        .filter((c) => {
          const to = profiles.find((p) => p.id === c.toProfileId);
          return reader.isAdmin || to?.assignedAgentId === reader.accountId;
        })
        .map((c) => ({
          connectionId: c.id,
          createdAt: '2026-10-12T00:00:00.000Z',
          waitingSince: '2026-10-12T00:00:00.000Z',
          remindersSent: c.reminders,
          note: c.note,
          position: '2026-10-12T00:00:00.000000Z',
          asker: {
            profileId: c.fromProfileId,
            memberCode: 'M1',
            fullName: 'A',
            age: null,
            professionCode: null,
            currentDistrictCode: null,
          },
          client: {
            profileId: c.toProfileId,
            memberCode: 'M2',
            fullName: 'B',
            age: null,
            professionCode: null,
            currentDistrictCode: null,
          },
        })),
    reviewCount: async (_a: string, reader: { accountId: string; isAdmin: boolean }) =>
      [...connections.values()].filter((c) => {
        const to = profiles.find((p) => p.id === c.toProfileId);
        return (
          c.status === 'in_review' && (reader.isAdmin || to?.assignedAgentId === reader.accountId)
        );
      }).length,
    dueReminders: async () =>
      [...connections.values()]
        .filter((c) => c.status === 'in_review' && c.due)
        .map((c) => ({
          id: c.id,
          fromProfileId: c.fromProfileId,
          toProfileId: c.toProfileId,
          assignedAgentId: profiles.find((p) => p.id === c.toProfileId)?.assignedAgentId ?? null,
          remindersSent: c.reminders,
        })),
    markReminded: async (_a: string, cid: string) => {
      const c = connections.get(cid);
      if (c) {
        c.reminders += 1;
        c.due = false;
      }
    },
    respond: async (
      _a: string,
      cid: string,
      status: 'accepted' | 'declined',
      _by: string,
      reason?: string | null,
      viaAdviser = false,
    ) => {
      const c = connections.get(cid);
      if (!c || c.status !== 'pending') return false;
      c.status = status;
      // As the SQL does: an acceptance shares both sides, except a side who chose the adviser.
      if (status === 'accepted') {
        if (!viaAdviser) c.toShared = true;
        if (c.fromVia === false) c.fromShared = true;
      }
      reasons.push(reason);
      return true;
    },
    withdraw: async (_a: string, cid: string, from: string) => {
      const c = connections.get(cid);
      if (!c || !['pending', 'in_review'].includes(c.status) || c.fromProfileId !== from)
        return false;
      c.status = 'withdrawn';
      return true;
    },
    share: async (_a: string, cid: string, profile: string, side: 'from' | 'to') => {
      const c = connections.get(cid);
      if (!c || c.status !== 'accepted') return false;
      if (side === 'from' && c.fromProfileId === profile) c.fromShared = true;
      else if (side === 'to' && c.toProfileId === profile) c.toShared = true;
      else return false;
      return true;
    },
    notify: async (
      _a: string,
      to: string,
      kind: string,
      _c: string,
      forProfile: string,
      about: string,
    ) => {
      notices.push({ to, kind, forProfile, about });
    },
    notifications: async () => [],
    releaseBoth: async () => {},
    unreadCount: async (_a: string, account: string) => {
      unread.calls.push(['count', account]);
      return unread.value;
    },
    markRead: async (_a: string, account: string, ids: readonly string[] | null) => {
      unread.calls.push(['read', account, ids]);
      return ids ? ids.length : unread.value;
    },
    connections: async () => [],
    staffList: async () => [],
    appendEvent: async (event: { type: string }) => {
      events.push(event.type);
    },
  } as unknown as ConnectionUnit;
  const service = new ConnectionService({ inTransaction: async (_a, work) => work(unit) });
  return { service, connections, notices, events, unread, reasons };
}

const refused = (status: number, code?: string) => (e: unknown) =>
  e instanceof AppError && e.status === status && (code === undefined || e.code === code);
const only = <T>(list: T[]) => {
  assert.equal(list.length, 1);
  return list[0]!;
};

await test('only a member with a published profile asks, and only for someone in their window', async () => {
  const t = fake();
  await assert.rejects(t.service.send(agent, PROFILE.them, 'c'), refused(403));
  await assert.rejects(
    t.service.send(actorOf(id(900), 'member'), PROFILE.them, 'c'),
    refused(404, 'PROFILE_NOT_FOUND'),
  );
  // Not in the window, unknown, or oneself: all just "not found".
  await assert.rejects(
    t.service.send(me, PROFILE.assisted, 'c'),
    refused(404, 'PROFILE_NOT_FOUND'),
  );
  await assert.rejects(t.service.send(me, id(999), 'c'), refused(404, 'PROFILE_NOT_FOUND'));
  await assert.rejects(t.service.send(me, PROFILE.me, 'c'), refused(404, 'PROFILE_NOT_FOUND'));
  assert.equal(t.connections.size, 0);
  assert.equal(t.notices.length, 0);
  // A profile that is not published cannot ask.
  const paused = actorOf(id(106), 'member');
  await assert.rejects(
    fake([[PROFILE.paused, PROFILE.them]]).service.send(paused, PROFILE.them, 'c'),
    refused(409, 'PROFILE_NOT_PUBLISHED'),
  );
});

await test('a request is stored once, tells the person asked, and asking again changes nothing', async () => {
  const t = fake();
  const first = await t.service.send(me, PROFILE.them, 'c');
  assert.deepEqual([first.outcome, first.status], ['requested', 'in_review']);
  // The person asked is not told yet. Nobody looks after them, so the admins review it.
  assert.deepEqual(t.notices, [
    { to: ACCOUNT.admin, kind: 'connection_review', forProfile: PROFILE.them, about: PROFILE.me },
  ]);
  assert.deepEqual(t.events, ['interest.requested']);
  const again = await t.service.send(me, PROFILE.them, 'c');
  assert.deepEqual([again.outcome, again.connectionId], ['unchanged', first.connectionId]);
  assert.equal(t.connections.size, 1);
  assert.equal(t.notices.length, 1);
  assert.equal(t.events.length, 1);
});

await test("the asker's own agent is told about the proposal, unless they already look after both sides", async () => {
  const t = fake([
    [PROFILE.managed, PROFILE.them],
    [PROFILE.managed, PROFILE.assisted],
  ]);
  const managed = actorOf(ACCOUNT.managedOwner, 'member');
  await t.service.send(managed, PROFILE.them, 'c');
  assert.deepEqual(t.notices, [
    {
      to: ACCOUNT.admin,
      kind: 'connection_review',
      forProfile: PROFILE.them,
      about: PROFILE.managed,
    },
    {
      to: ACCOUNT.agent,
      kind: 'connection_sent',
      forProfile: PROFILE.managed,
      about: PROFILE.them,
    },
  ]);
  // The same agent looks after the assisted client: the request line is enough, no second line.
  t.notices.length = 0;
  await t.service.send(managed, PROFILE.assisted, 'c');
  assert.deepEqual(
    t.notices.map((n) => n.kind),
    ['connection_request'],
  );
});

await test('two people asking each other end as one accepted connection, and both are told', async () => {
  const t = fake([
    [PROFILE.me, PROFILE.them],
    [PROFILE.them, PROFILE.me],
  ]);
  const first = await t.service.send(me, PROFILE.them, 'c');
  // While the first request waits for review the other side's ask changes nothing: it is not theirs to see yet.
  const early = await t.service.send(them, PROFILE.me, 'c');
  assert.deepEqual(
    [early.outcome, early.status, early.connectionId],
    ['unchanged', 'in_review', first.connectionId],
  );
  await t.service.review(admin, first.connectionId, true, 'c');
  const second = await t.service.send(them, PROFILE.me, 'c');
  assert.deepEqual(
    [second.outcome, second.status, second.connectionId],
    ['accepted', 'accepted', first.connectionId],
  );
  assert.equal(t.connections.size, 1);
  assert.equal(only([...t.connections.values()]).status, 'accepted');
  const accepted = t.notices.filter((n) => n.kind === 'connection_accepted');
  assert.deepEqual(accepted.map((n) => n.to).sort(), [ACCOUNT.me, ACCOUNT.them].sort());
  assert.deepEqual(t.events, [
    'interest.requested',
    'interest.review_approved',
    'interest.accepted',
  ]);
  // Asking again after that changes nothing.
  assert.equal((await t.service.send(me, PROFILE.them, 'c')).outcome, 'unchanged');
});

await test('only the person asked answers, once, and the asker is told', async () => {
  const t = fake();
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c');
  // Not before the agent has approved it.
  await assert.rejects(
    t.service.respond(them, connectionId, true, 'c'),
    refused(409, 'CONNECTION_NOT_PENDING'),
  );
  await t.service.review(admin, connectionId, true, 'c');
  await assert.rejects(
    t.service.respond(me, connectionId, true, 'c'),
    refused(404, 'CONNECTION_NOT_FOUND'),
  );
  await assert.rejects(
    t.service.respond(actorOf(id(900), 'member'), connectionId, true, 'c'),
    refused(404),
  );
  await t.service.respond(them, connectionId, true, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'accepted');
  const told = t.notices
    .filter((n) => n.kind === 'connection_accepted')
    .map((n) => n.to)
    .sort();
  assert.deepEqual(told, [ACCOUNT.me, ACCOUNT.them].sort());
  await assert.rejects(
    t.service.respond(them, connectionId, false, 'c'),
    refused(409, 'CONNECTION_NOT_PENDING'),
  );
});

await test('a decline carries its reason to the record, and an accept never does', async () => {
  const t = fake([
    [PROFILE.me, PROFILE.them],
    [PROFILE.them, PROFILE.me],
  ]);
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c');
  await t.service.review(admin, connectionId, true, 'c');
  await t.service.respond(them, connectionId, false, 'c', 'location');
  assert.deepEqual(t.reasons, ['location']);
  const u = fake([
    [PROFILE.me, PROFILE.them],
    [PROFILE.them, PROFILE.me],
  ]);
  const second = await u.service.send(me, PROFILE.them, 'c');
  await u.service.review(admin, second.connectionId, true, 'c');
  await u.service.respond(them, second.connectionId, true, 'c', 'location');
  assert.deepEqual(u.reasons, [null]);
});

await test('a declined pair stays declined, and only the asker is told', async () => {
  const t = fake([
    [PROFILE.me, PROFILE.them],
    [PROFILE.them, PROFILE.me],
  ]);
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c');
  await t.service.review(admin, connectionId, true, 'c');
  await t.service.respond(them, connectionId, false, 'c');
  assert.deepEqual(
    t.notices.filter((n) => n.kind === 'connection_declined'),
    [{ to: ACCOUNT.me, kind: 'connection_declined', forProfile: PROFILE.me, about: PROFILE.them }],
  );
  await assert.rejects(t.service.send(me, PROFILE.them, 'c'), refused(409, 'CONNECTION_DECLINED'));
  await assert.rejects(t.service.send(them, PROFILE.me, 'c'), refused(409, 'CONNECTION_DECLINED'));
});

await test('a request can be withdrawn by the asker only, and asked again by either side', async () => {
  const t = fake([
    [PROFILE.me, PROFILE.them],
    [PROFILE.them, PROFILE.me],
  ]);
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c');
  await assert.rejects(
    t.service.withdraw(them, connectionId, 'c'),
    refused(404, 'CONNECTION_NOT_FOUND'),
  );
  await t.service.withdraw(me, connectionId, 'c');
  await assert.rejects(
    t.service.withdraw(me, connectionId, 'c'),
    refused(409, 'CONNECTION_NOT_PENDING'),
  );
  await assert.rejects(
    t.service.respond(them, connectionId, true, 'c'),
    refused(409, 'CONNECTION_NOT_PENDING'),
  );
  // The other side may now be the one who asks: the same row, turned round.
  const again = await t.service.send(them, PROFILE.me, 'c');
  assert.deepEqual([again.outcome, again.connectionId], ['requested', connectionId]);
  assert.equal(t.connections.size, 1);
  assert.equal(t.connections.get(connectionId)?.fromProfileId, PROFILE.them);
});

await test('a side who chose the adviser may still share by hand, only inside an accepted connection', async () => {
  const t = fake();
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c', null, true);
  await assert.rejects(
    t.service.shareContact(me, connectionId, 'c'),
    refused(409, 'CONNECTION_NOT_ACCEPTED'),
  );
  await t.service.review(admin, connectionId, true, 'c');
  await t.service.respond(them, connectionId, true, 'c', undefined, true);
  assert.deepEqual(
    [t.connections.get(connectionId)!.fromShared, t.connections.get(connectionId)!.toShared],
    [false, false],
  );
  await t.service.shareContact(me, connectionId, 'c');
  const stored = t.connections.get(connectionId)!;
  assert.deepEqual([stored.fromShared, stored.toShared], [true, false]);
  // The other side is told that there is something new to look at.
  assert.deepEqual(t.notices.at(-1), {
    to: ACCOUNT.them,
    kind: 'contact_shared',
    forProfile: PROFILE.them,
    about: PROFILE.me,
  });
  await assert.rejects(
    t.service.shareContact(actorOf(id(900), 'member'), connectionId, 'c'),
    refused(404),
  );
  assert.ok(t.events.includes('interest.contact_shared'));
});

await test('a client with no login is answered for by the agent who looks after them', async () => {
  const t = fake([[PROFILE.me, PROFILE.assisted]]);
  const { connectionId } = await t.service.send(me, PROFILE.assisted, 'c');
  // The agent, not the client, is told.
  assert.deepEqual(t.notices, [
    {
      to: ACCOUNT.agent,
      kind: 'connection_request',
      forProfile: PROFILE.assisted,
      about: PROFILE.me,
    },
  ]);
  // Another agent cannot answer; the agent who looks after the client, and an admin, can.
  await assert.rejects(
    t.service.staffRespond(stranger, PROFILE.assisted, connectionId, true, 'c'),
    refused(404, 'PROFILE_NOT_FOUND'),
  );
  await assert.rejects(
    t.service.staffRespond(me, PROFILE.assisted, connectionId, true, 'c'),
    refused(403),
  );
  await t.service.staffRespond(agent, PROFILE.assisted, connectionId, true, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'accepted');
  await t.service.staffShareContact(admin, PROFILE.assisted, connectionId, 'c');
  assert.equal(t.connections.get(connectionId)?.toShared, true);
  // The asker is told it was accepted.
  assert.ok(t.notices.some((n) => n.to === ACCOUNT.me && n.kind === 'connection_accepted'));
});

await test('staff answer for a member who has a login too, once the request has passed review', async () => {
  const t = fake();
  const { connectionId } = await t.service.send(me, PROFILE.them, 'c');
  // Still in review: there is nothing to answer yet.
  await assert.rejects(t.service.staffRespond(admin, PROFILE.them, connectionId, true, 'c'));
  await t.service.review(admin, connectionId, true, 'c');
  await t.service.staffRespond(admin, PROFILE.them, connectionId, true, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'accepted');
});

await test('a request to a client nobody looks after is kept, and the admins are told', async () => {
  const t = fake([[PROFILE.me, PROFILE.orphan]]);
  await t.service.send(me, PROFILE.orphan, 'c');
  assert.equal(t.connections.size, 1);
  assert.deepEqual(t.notices, [
    {
      to: ACCOUNT.admin,
      kind: 'connection_request',
      forProfile: PROFILE.orphan,
      about: PROFILE.me,
    },
  ]);
});

await test('a request to a member with a login waits for review: the agent is told, the member is not', async () => {
  const t = fake([[PROFILE.me, PROFILE.managed]]);
  const { connectionId, status } = await t.service.send(me, PROFILE.managed, 'c');
  assert.equal(status, 'in_review');
  assert.deepEqual(t.notices, [
    {
      to: ACCOUNT.agent,
      kind: 'connection_review',
      forProfile: PROFILE.managed,
      about: PROFILE.me,
    },
  ]);
  // Approving tells the member, and tells the asker that it went through and now waits for them.
  await t.service.review(agent, connectionId, true, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'pending');
  assert.deepEqual(t.notices.slice(-2), [
    {
      to: ACCOUNT.managedOwner,
      kind: 'connection_request',
      forProfile: PROFILE.managed,
      about: PROFILE.me,
    },
    {
      to: ACCOUNT.me,
      kind: 'connection_forwarded',
      forProfile: PROFILE.me,
      about: PROFILE.managed,
    },
  ]);
  await assert.rejects(
    t.service.review(agent, connectionId, true, 'c'),
    refused(409, 'CONNECTION_NOT_IN_REVIEW'),
  );
});

await test('rejecting tells the asker it was declined, and only staff reopen the pair', async () => {
  const t = fake([
    [PROFILE.me, PROFILE.managed],
    [PROFILE.managed, PROFILE.me],
  ]);
  const { connectionId } = await t.service.send(me, PROFILE.managed, 'c');
  await t.service.review(agent, connectionId, false, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'declined');
  assert.deepEqual(t.notices.at(-1), {
    to: ACCOUNT.me,
    kind: 'connection_declined',
    forProfile: PROFILE.me,
    about: PROFILE.managed,
  });
  await assert.rejects(
    t.service.send(me, PROFILE.managed, 'c'),
    refused(409, 'CONNECTION_DECLINED'),
  );
  // A member cannot reopen it, and neither can an agent who looks after neither side.
  await assert.rejects(t.service.reopen(me, connectionId, 'c'), refused(403));
  await assert.rejects(t.service.reopen(stranger, connectionId, 'c'), refused(404));
  await t.service.reopen(agent, connectionId, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'withdrawn');
  await assert.rejects(
    t.service.reopen(agent, connectionId, 'c'),
    refused(409, 'CONNECTION_NOT_DECLINED'),
  );
  // Now either side can ask again.
  const again = await t.service.send(me, PROFILE.managed, 'c');
  assert.deepEqual([again.outcome, again.status], ['requested', 'in_review']);
  assert.ok(t.events.includes('interest.reopened'));
});

await test('only the agent who looks after the person asked, or an admin, reviews', async () => {
  const t = fake([[PROFILE.me, PROFILE.managed]]);
  const { connectionId } = await t.service.send(me, PROFILE.managed, 'c');
  await assert.rejects(t.service.review(me, connectionId, true, 'c'), refused(403));
  await assert.rejects(
    t.service.review(stranger, connectionId, true, 'c'),
    refused(404, 'CONNECTION_NOT_FOUND'),
  );
  // The queue shows each reader only their own, and an admin all of them.
  assert.equal((await t.service.reviewQueue(agent, { limit: 10 })).total, 1);
  assert.equal((await t.service.reviewQueue(stranger, { limit: 10 })).total, 0);
  const queue = await t.service.reviewQueue(admin, { limit: 10 });
  assert.deepEqual(
    [queue.items.length, queue.items[0]?.client.profileId, queue.next],
    [1, PROFILE.managed, null],
  );
  await assert.rejects(t.service.reviewQueue(me, { limit: 10 }), refused(403));
  await t.service.review(admin, connectionId, true, 'c');
});

await test('a request waiting for review can be withdrawn by the asker', async () => {
  const t = fake([[PROFILE.me, PROFILE.managed]]);
  const { connectionId } = await t.service.send(me, PROFILE.managed, 'c');
  await t.service.withdraw(me, connectionId, 'c');
  assert.equal(t.connections.get(connectionId)?.status, 'withdrawn');
  await assert.rejects(
    t.service.review(agent, connectionId, true, 'c'),
    refused(409, 'CONNECTION_NOT_IN_REVIEW'),
  );
});

await test('the person asked is told when a request they had been shown is taken back, and not otherwise', async () => {
  // Approved by the agent, so the person asked has been shown it.
  const shown = fake([[PROFILE.me, PROFILE.managed]]);
  const sent = await shown.service.send(me, PROFILE.managed, 'c');
  await shown.service.review(agent, sent.connectionId, true, 'c');
  shown.notices.length = 0;
  await shown.service.withdraw(me, sent.connectionId, 'c');
  assert.deepEqual(
    shown.notices.filter((n) => n.kind === 'connection_withdrawn').map((n) => n.forProfile),
    [PROFILE.managed],
  );

  // Still waiting for the agent: the person asked never saw it.
  const waiting = fake([[PROFILE.me, PROFILE.managed]]);
  const queued = await waiting.service.send(me, PROFILE.managed, 'c');
  waiting.notices.length = 0;
  await waiting.service.withdraw(me, queued.connectionId, 'c');
  assert.equal(waiting.notices.filter((n) => n.kind === 'connection_withdrawn').length, 0);
});

await test('requests that waited too long are reminded about: the agent first, the admins from the third', async () => {
  const t = fake([[PROFILE.me, PROFILE.managed]]);
  const { connectionId } = await t.service.send(me, PROFILE.managed, 'c');
  const request = t.connections.get(connectionId)!;
  t.notices.length = 0;
  // Nothing is due yet.
  assert.equal(await t.service.remindStale(agencyId, 'job'), 0);
  // Two reminders go to the agent only; the third also goes to the admins.
  for (const round of [0, 1, 2]) {
    request.due = true;
    assert.equal(await t.service.remindStale(agencyId, 'job'), 1);
    const sent = t.notices.splice(0);
    assert.ok(sent.every((n) => n.kind === 'connection_review_reminder'));
    const to = sent.map((n) => n.to).sort();
    assert.deepEqual(to, round < 2 ? [ACCOUNT.agent] : [ACCOUNT.admin, ACCOUNT.agent].sort());
  }
  assert.equal(request.reminders, 3);
  assert.equal(t.events.filter((e) => e === 'interest.review_reminded').length, 3);
  // A request nobody looks after goes to the admins at once.
  const orphanRun = fake([[PROFILE.me, PROFILE.them]]);
  const sent = await orphanRun.service.send(me, PROFILE.them, 'c');
  orphanRun.connections.get(sent.connectionId)!.due = true;
  orphanRun.notices.length = 0;
  await orphanRun.service.remindStale(agencyId, 'job');
  assert.deepEqual(
    orphanRun.notices.map((n) => n.to),
    [ACCOUNT.admin],
  );
});

await test('the note travels with the request and a repeat ask keeps it', async () => {
  const t = fake([[PROFILE.me, PROFILE.managed]]);
  const { connectionId } = await t.service.send(me, PROFILE.managed, 'c', 'Assalamu alaikum');
  assert.equal(t.connections.get(connectionId)?.note, 'Assalamu alaikum');
  await t.service.send(me, PROFILE.managed, 'c', 'ignored second note');
  assert.equal(t.connections.get(connectionId)?.note, 'Assalamu alaikum');
});

await test('the inbox needs a valid cursor', async () => {
  const t = fake();
  await assert.rejects(
    t.service.notifications(me, { limit: 5, after: 'garbage' }),
    refused(400, 'INVALID_REQUEST'),
  );
  assert.deepEqual(await t.service.notifications(me, { limit: 5 }), { items: [], next: null });
});

await test('the bell counts only the account’s own unread lines, and marking read is scoped to it', async () => {
  const t = fake();
  assert.equal(await t.service.unreadCount(me), 3);
  await t.service.markRead(me, null);
  await t.service.markRead(me, ['11111111-1111-4111-8111-111111111111']);
  assert.deepEqual(t.unread.calls, [
    ['count', me.accountId],
    ['read', me.accountId, null],
    ['read', me.accountId, ['11111111-1111-4111-8111-111111111111']],
  ]);
});

await test('a reason is only taken with a decline, and only from the pick-list', () => {
  assert.equal(respondSchema.safeParse({ response: 'decline', reason: 'religion' }).success, true);
  assert.equal(respondSchema.safeParse({ response: 'decline' }).success, true);
  assert.equal(respondSchema.safeParse({ response: 'accept', reason: 'religion' }).success, false);
  assert.equal(
    respondSchema.safeParse({ response: 'decline', reason: 'she is rude' }).success,
    false,
  );
});

await test('accepting shares both sides contact at once, except a side who chose the adviser', async () => {
  const t = fake();
  const both = await t.service.send(me, PROFILE.them, 'c');
  await t.service.review(admin, both.connectionId, true, 'c');
  await t.service.respond(them, both.connectionId, true, 'c');
  const c = t.connections.get(both.connectionId);
  assert.equal(c?.fromShared, true);
  assert.equal(c?.toShared, true);

  const u = fake();
  const adviser = await u.service.send(me, PROFILE.them, 'c', null, true);
  await u.service.review(admin, adviser.connectionId, true, 'c');
  await u.service.respond(them, adviser.connectionId, true, 'c', undefined, false);
  assert.equal(u.connections.get(adviser.connectionId)?.fromShared, false);
  assert.equal(u.connections.get(adviser.connectionId)?.toShared, true);

  const v = fake();
  const mine = await v.service.send(me, PROFILE.them, 'c');
  await v.service.review(admin, mine.connectionId, true, 'c');
  await v.service.respond(them, mine.connectionId, true, 'c', undefined, true);
  assert.equal(v.connections.get(mine.connectionId)?.fromShared, true);
  assert.equal(v.connections.get(mine.connectionId)?.toShared, false);
});

await test('the adviser choice is only taken with an accept', () => {
  assert.equal(
    respondSchema.safeParse({ response: 'accept', contactViaAdviser: true }).success,
    true,
  );
  assert.equal(
    respondSchema.safeParse({ response: 'decline', contactViaAdviser: true }).success,
    false,
  );
  assert.equal(
    respondSchema.safeParse({ response: 'decline', contactViaAdviser: false }).success,
    true,
  );
});

await test("both agents are told when a proposal is accepted, and the asking side's agent when it is declined", async () => {
  const x = actorOf(ACCOUNT.xOwner, 'member');
  const y = actorOf(ACCOUNT.yOwner, 'member');
  const yAgent = actorOf(ACCOUNT.yAgent, 'agent');
  const t = fake([
    [PROFILE.x, PROFILE.y],
    [PROFILE.y, PROFILE.x],
  ]);
  const { connectionId } = await t.service.send(x, PROFILE.y, 'c');
  // The asked person's agent reviews it and the asker's agent hears it was sent.
  assert.ok(
    t.notices.some(
      (n) =>
        n.to === ACCOUNT.yAgent && n.kind === 'connection_review' && n.forProfile === PROFILE.y,
    ),
  );
  assert.ok(t.notices.some((n) => n.to === ACCOUNT.xAgent && n.kind === 'connection_sent'));
  await t.service.review(yAgent, connectionId, true, 'c');
  await t.service.respond(y, connectionId, true, 'c');
  const toAgents = t.notices
    .filter(
      (n) => n.kind === 'connection_accepted' && [ACCOUNT.xAgent, ACCOUNT.yAgent].includes(n.to),
    )
    .map((n) => ({ to: n.to, forProfile: n.forProfile, about: n.about }));
  assert.deepEqual(
    toAgents.sort((a, b) => a.to.localeCompare(b.to)),
    [
      { to: ACCOUNT.xAgent, forProfile: PROFILE.x, about: PROFILE.y },
      { to: ACCOUNT.yAgent, forProfile: PROFILE.y, about: PROFILE.x },
    ],
  );

  // A decline tells the asker's agent only; an agent who answers for their client is not told of their own act.
  const u = fake([[PROFILE.x, PROFILE.y]]);
  const second = await u.service.send(x, PROFILE.y, 'c');
  await u.service.review(yAgent, second.connectionId, true, 'c');
  await u.service.staffRespond(yAgent, PROFILE.y, second.connectionId, false, 'c');
  const declined = u.notices.filter(
    (n) => n.kind === 'connection_declined' && [ACCOUNT.xAgent, ACCOUNT.yAgent].includes(n.to),
  );
  assert.deepEqual(
    declined.map((n) => [n.to, n.forProfile, n.about]),
    [[ACCOUNT.xAgent, PROFILE.x, PROFILE.y]],
  );
});
