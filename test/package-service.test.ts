import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEvent } from '../src/bo/event.js';
import {
  allFeatures,
  packageInputSchema,
  packageState,
  reminderDue,
  type ClientPackage,
  type MembershipPackage,
  type PackageSnapshot,
} from '../src/bo/membership-package.js';
import type { PackageProfile } from '../src/db/raw/repository/package-repository.js';
import type { PackageUnit } from '../src/db/service/package-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { PackageService } from '../src/service/package-service.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const OTHER_AGENT = '44444444-4444-4444-8444-444444444444';
const MEMBER = '55555555-5555-4555-8555-555555555555';
const PROFILE = '66666666-6666-4666-8666-666666666666';
const admin = { agencyId: AGENCY, accountId: ADMIN, role: 'admin' as const };
const agent = { agencyId: AGENCY, accountId: AGENT, role: 'agent' as const };
const otherAgent = { agencyId: AGENCY, accountId: OTHER_AGENT, role: 'agent' as const };
const member = { agencyId: AGENCY, accountId: MEMBER, role: 'member' as const };
const DAY = 86_400_000;

const t = (en: string) => ({ bn: `${en} (bn)`, en });
function pkg(
  id: string,
  position: number,
  extra: Partial<MembershipPackage> = {},
): MembershipPackage {
  return {
    id,
    position,
    look: 'basic',
    name: t(`P${position}`),
    badge: t('Badge'),
    summary: t('Summary'),
    features: [t(`F${position}`)],
    includesPrevious: position > 1,
    durationMonths: 6,
    visible: true,
    ...extra,
  };
}

interface Row {
  id: string;
  packageId: string;
  snapshot: PackageSnapshot;
  durationMonths: number | null;
  assignedAt: Date;
  startsAt: Date | null;
  endsAt: Date | null;
  endedAt: Date | null;
  endReason: 'changed' | 'removed' | null;
  endingRemindedAt: Date | null;
  expiredRemindedAt: Date | null;
}

function addMonths(at: Date, months: number) {
  const next = new Date(at);
  next.setUTCMonth(next.getUTCMonth() + months);
  return next;
}

function setup(options: { totalFee?: boolean; agentId?: string | null } = {}) {
  let clock = new Date('2026-12-21T06:00:00Z');
  let seq = 0;
  const list = [
    pkg('a0000000-0000-4000-8000-000000000001', 1),
    pkg('a0000000-0000-4000-8000-000000000002', 2),
    pkg('a0000000-0000-4000-8000-000000000003', 3, { visible: false }),
    pkg('a0000000-0000-4000-8000-000000000004', 4, { durationMonths: null }),
  ];
  const profile: PackageProfile = {
    id: PROFILE,
    memberCode: 'M1234567',
    assignedAgentId: options.agentId === undefined ? AGENT : options.agentId,
    ownerAccountId: MEMBER,
  };
  const rows: Row[] = [];
  const events: WorkflowEvent[] = [];
  const told: { to: string; template: string; what: string }[] = [];
  const state = { totalFee: options.totalFee ?? false, locked: 0 };
  const start = (at: Date) => {
    for (const row of rows)
      if (!row.endedAt && !row.startsAt) {
        row.startsAt = at;
        row.endsAt = row.durationMonths === null ? null : addMonths(at, row.durationMonths);
      }
  };
  const view = (row: Row, now: Date): ClientPackage => ({
    ...row.snapshot,
    id: row.id,
    packageId: row.packageId,
    durationMonths: row.durationMonths,
    state: packageState(row, now),
    assignedAt: row.assignedAt.toISOString(),
    assignedBy: 'Agent Salma',
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    endReason: row.endReason,
  });

  const unit: PackageUnit = {
    packages: async () => list.map((item) => ({ ...item })).sort((a, b) => a.position - b.position),
    insertPackage: async (_agency, input, position) => {
      const id = `b0000000-0000-4000-8000-00000000000${++seq}`;
      list.push({ id, position, ...input });
      return id;
    },
    updatePackage: async (_agency, id, input) => {
      const found = list.find((item) => item.id === id);
      if (!found) return false;
      Object.assign(found, input);
      return true;
    },
    removePackage: async (_agency, id) => {
      const at = list.findIndex((item) => item.id === id);
      if (at < 0) return false;
      list.splice(at, 1);
      return true;
    },
    setPosition: async (_agency, id, position) => {
      list.find((item) => item.id === id)!.position = position;
    },
    profileById: async (_agency, id, lock) => {
      if (lock) state.locked++;
      return id === PROFILE ? profile : null;
    },
    ownProfile: async (_agency, accountId) => (accountId === MEMBER ? profile : null),
    clientPackages: async (_agency, _profile, now) =>
      [...rows]
        .sort((a, b) => Number(a.endedAt !== null) - Number(b.endedAt !== null))
        .map((row) => view(row, now)),
    hasTotalFee: async () => state.totalFee,
    insertClientPackage: async (_agency, row) => {
      rows.push({
        id: `c0000000-0000-4000-8000-00000000000${rows.length + 1}`,
        packageId: row.packageId,
        snapshot: row.snapshot,
        durationMonths: row.durationMonths,
        assignedAt: row.at,
        startsAt: null,
        endsAt: null,
        endedAt: null,
        endReason: null,
        endingRemindedAt: null,
        expiredRemindedAt: null,
      });
    },
    startWaiting: async (_agency, _profile, at) => start(at),
    endCurrent: async (_agency, _profile, _by, reason, at) => {
      const current = rows.find((row) => !row.endedAt);
      if (!current) return false;
      current.endedAt = at;
      current.endReason = reason;
      return true;
    },
    dueReminders: async () =>
      rows
        .filter((row) => !row.endedAt && row.endsAt)
        .map((row) => ({
          id: row.id,
          profileId: PROFILE,
          memberCode: profile.memberCode,
          agentId: profile.assignedAgentId,
          endsAt: row.endsAt!,
          endingRemindedAt: row.endingRemindedAt,
          expiredRemindedAt: row.expiredRemindedAt,
        })),
    markReminded: async (_agency, id, which, at) => {
      const row = rows.find((item) => item.id === id)!;
      if (which === 'ending') row.endingRemindedAt = at;
      else {
        row.expiredRemindedAt = at;
        row.endingRemindedAt ??= at;
      }
    },
    adminIds: async () => [ADMIN],
    notifyStaff: async (_agency, to, template, what, profileId) => {
      assert.equal(profileId, PROFILE);
      told.push({ to, template, what });
    },
    appendEvent: async (event) => {
      events.push(event);
    },
  };
  const service = new PackageService(
    { inTransaction: async (_agency, work) => work(unit as never) as never },
    () => clock,
  );
  return {
    service,
    list,
    rows,
    events,
    told,
    state,
    start,
    advance: (days: number) => {
      clock = new Date(clock.getTime() + days * DAY);
    },
    now: () => clock,
  };
}

const rejects = (code: string) => (error: unknown) =>
  error instanceof AppError && error.code === code;

void test('a package lists the services of the packages it includes, skipping hidden ones', () => {
  const list = [
    pkg('1', 1, { includesPrevious: false }),
    pkg('2', 2),
    pkg('3', 3, { visible: false }),
    pkg('4', 4),
    pkg('5', 5, { includesPrevious: false }),
  ];
  assert.deepEqual(
    allFeatures(list[3]!, list).map((item) => item.en),
    ['F1', 'F2', 'F4'],
  );
  assert.deepEqual(
    allFeatures(list[4]!, list).map((item) => item.en),
    ['F5'],
  );
  // A hidden package still knows its own services.
  assert.deepEqual(
    allFeatures(list[2]!, list).map((item) => item.en),
    ['F1', 'F2', 'F3'],
  );
});

void test('state and reminders follow the dates', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const later = (days: number) => new Date(now.getTime() + days * DAY);
  assert.equal(packageState({ startsAt: null, endsAt: null, endedAt: null }, now), 'waiting');
  assert.equal(packageState({ startsAt: now, endsAt: later(30), endedAt: null }, now), 'active');
  assert.equal(packageState({ startsAt: now, endsAt: null, endedAt: null }, now), 'active');
  assert.equal(
    packageState({ startsAt: later(-60), endsAt: later(-1), endedAt: null }, now),
    'expired',
  );
  assert.equal(packageState({ startsAt: now, endsAt: later(30), endedAt: now }, now), 'ended');
  const due = (endsAt: Date | null, ending: Date | null = null, expired: Date | null = null) =>
    reminderDue({ endsAt, endingRemindedAt: ending, expiredRemindedAt: expired }, now);
  assert.equal(due(null), null);
  assert.equal(due(later(20)), null);
  assert.equal(due(later(14)), 'ending');
  assert.equal(due(later(3), now), null);
  assert.equal(due(later(-1)), 'expired');
  assert.equal(due(later(-1), now), 'expired');
  assert.equal(due(later(-1), now, now), null);
});

void test('the package input needs a name in one language and a sensible duration', () => {
  const input = {
    look: 'elite',
    name: { bn: 'এলিট', en: '' },
    badge: { en: 'VIP' },
    summary: { en: 'For families who want more.' },
    features: [{ en: 'Senior adviser' }],
    includesPrevious: true,
    durationMonths: 12,
    visible: true,
  };
  assert.equal(packageInputSchema.parse(input).badge.bn, '');
  assert.throws(() => packageInputSchema.parse({ ...input, name: { bn: ' ', en: '' } }));
  assert.throws(() => packageInputSchema.parse({ ...input, durationMonths: 0 }));
  assert.throws(() => packageInputSchema.parse({ ...input, durationMonths: 61 }));
  assert.throws(() => packageInputSchema.parse({ ...input, look: 'gold' }));
  assert.throws(() => packageInputSchema.parse({ ...input, extra: 1 }));
  assert.equal(packageInputSchema.parse({ ...input, durationMonths: null }).durationMonths, null);
});

void test('only an admin keeps the list; the public sees visible packages without admin fields', async () => {
  const { service, events } = setup();
  await assert.rejects(service.adminList(agent), rejects('ROLE_FORBIDDEN'));
  const shown = await service.publicList(AGENCY);
  assert.equal(shown.length, 3);
  assert.ok(shown.every((item) => !('visible' in item) && !('position' in item)));
  const input = packageInputSchema.parse({
    look: 'premium',
    name: { en: 'New' },
    badge: { en: 'B' },
    summary: { en: 'S' },
    features: [],
    includesPrevious: false,
    durationMonths: 3,
    visible: true,
  });
  const after = await service.create(admin, input, 'c1');
  assert.equal(after.length, 5);
  assert.equal(after.at(-1)!.position, 5);
  assert.equal(events.at(-1)!.type, 'package.created');
  await assert.rejects(
    service.update(admin, 'ffffffff-ffff-4fff-8fff-ffffffffffff', input, 'c2'),
    rejects('PACKAGE_NOT_FOUND'),
  );
});

void test('a list of more than twelve is refused, and an order must name every package once', async () => {
  const { service, list } = setup();
  while (list.length < 12)
    list.push(pkg(`d0000000-0000-4000-8000-0000000000${list.length + 10}`, list.length + 1));
  const input = packageInputSchema.parse({
    look: 'basic',
    name: { en: 'X' },
    badge: { en: 'B' },
    summary: { en: 'S' },
    features: [],
    includesPrevious: false,
    durationMonths: null,
    visible: true,
  });
  await assert.rejects(service.create(admin, input, 'c'), rejects('PACKAGE_LIMIT'));
  const ids = list.map((item) => item.id);
  await assert.rejects(service.reorder(admin, ids.slice(1), 'c'), rejects('ORDER_MISMATCH'));
  await assert.rejects(
    service.reorder(admin, [ids[0]!, ...ids.slice(0, -1)], 'c'),
    rejects('ORDER_MISMATCH'),
  );
  const reordered = await service.reorder(admin, [...ids].reverse(), 'c');
  assert.equal(reordered[0]!.id, ids.at(-1));
});

void test('a package given before the total fee waits, then starts when the fee is set', async () => {
  const { service, start, now, events, state } = setup();
  const view = await service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000002', 'c');
  assert.equal(view.current!.state, 'waiting');
  assert.equal(view.current!.startsAt, null);
  assert.deepEqual(
    view.current!.features.map((item) => item.en),
    ['F1', 'F2'],
  );
  assert.equal(state.locked, 1);
  assert.equal(events.at(-1)!.type, 'client_package.assigned');
  assert.equal(events.at(-1)!.subjectId, PROFILE);
  // What PaymentService.setTotalFee does through startWaitingPackageSql.
  start(now());
  const started = await service.clientView(agent, { kind: 'client', profileId: PROFILE });
  assert.equal(started.current!.state, 'active');
  assert.equal(started.current!.endsAt, addMonths(now(), 6).toISOString());
});

void test('a package given after the total fee starts at once; one with no duration never ends', async () => {
  const { service } = setup({ totalFee: true });
  const view = await service.assign(admin, PROFILE, 'a0000000-0000-4000-8000-000000000004', 'c');
  assert.equal(view.current!.state, 'active');
  assert.equal(view.current!.endsAt, null);
});

void test('changing the package ends the old one; the same one twice is refused; ending leaves none', async () => {
  const { service, rows } = setup({ totalFee: true });
  await service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c');
  await assert.rejects(
    service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c'),
    rejects('PACKAGE_ALREADY_GIVEN'),
  );
  const changed = await service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000002', 'c');
  assert.equal(changed.current!.packageId, 'a0000000-0000-4000-8000-000000000002');
  assert.equal(changed.history.length, 1);
  assert.equal(changed.history[0]!.endReason, 'changed');
  assert.equal(rows.filter((row) => !row.endedAt).length, 1);
  const ended = await service.end(agent, PROFILE, 'c');
  assert.equal(ended.current, null);
  assert.equal(ended.history.length, 2);
  await assert.rejects(service.end(agent, PROFILE, 'c'), rejects('NO_PACKAGE'));
  await assert.rejects(
    service.assign(agent, PROFILE, 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'c'),
    rejects('PACKAGE_NOT_FOUND'),
  );
});

void test('a later edit of the package does not change what the client was given', async () => {
  const { service, list } = setup();
  await service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c');
  list[0]!.features = [t('Changed')];
  const view = await service.clientView(agent, { kind: 'client', profileId: PROFILE });
  assert.deepEqual(
    view.current!.features.map((item) => item.en),
    ['F1'],
  );
});

void test('only staff who look after the client may see or change the package; a member sees only theirs', async () => {
  const { service } = setup();
  await assert.rejects(
    service.assign(otherAgent, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c'),
    rejects('PROFILE_NOT_FOUND'),
  );
  await assert.rejects(
    service.clientView(member, { kind: 'client', profileId: PROFILE }),
    rejects('ROLE_FORBIDDEN'),
  );
  await assert.rejects(service.clientView(agent, { kind: 'own' }), rejects('ROLE_FORBIDDEN'));
  await service.assign(admin, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c');
  const own = await service.clientView(member, { kind: 'own' });
  assert.equal(own.current!.packageId, 'a0000000-0000-4000-8000-000000000001');
  assert.deepEqual(own.history, []);
  assert.deepEqual(own.options, []);
  const staff = await service.clientView(agent, { kind: 'client', profileId: PROFILE });
  // Hidden packages are not offered.
  assert.equal(staff.options.length, 3);
});

void test('reminders go once 14 days before the end and once at the end, to the agent or every admin', async () => {
  const withAgent = setup({ totalFee: true });
  await withAgent.service.assign(agent, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c');
  assert.equal(await withAgent.service.remindDue(AGENCY, 'r'), 0);
  withAgent.advance(175);
  assert.equal(await withAgent.service.remindDue(AGENCY, 'r'), 1);
  assert.equal(await withAgent.service.remindDue(AGENCY, 'r'), 0);
  withAgent.advance(20);
  assert.equal(await withAgent.service.remindDue(AGENCY, 'r'), 1);
  assert.equal(await withAgent.service.remindDue(AGENCY, 'r'), 0);
  assert.deepEqual(withAgent.told, [
    { to: AGENT, template: 'package.ending', what: 'M1234567' },
    { to: AGENT, template: 'package.expired', what: 'M1234567' },
  ]);
  assert.deepEqual(
    withAgent.events.slice(-2).map((event) => [event.type, event.actorId, event.subjectId]),
    [
      ['client_package.ending_soon', null, PROFILE],
      ['client_package.expired', null, PROFILE],
    ],
  );
  // Ending stops nothing: the package is only "expired".
  const view = await withAgent.service.clientView(agent, { kind: 'client', profileId: PROFILE });
  assert.equal(view.current!.state, 'expired');

  const noAgent = setup({ totalFee: true, agentId: null });
  await noAgent.service.assign(admin, PROFILE, 'a0000000-0000-4000-8000-000000000001', 'c');
  noAgent.advance(400);
  assert.equal(await noAgent.service.remindDue(AGENCY, 'r'), 1);
  assert.deepEqual(noAgent.told, [{ to: ADMIN, template: 'package.expired', what: 'M1234567' }]);
});
