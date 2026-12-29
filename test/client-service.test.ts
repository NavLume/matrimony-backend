import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  clientInputSchema,
  clientListQuerySchema,
  type ClientListItem,
  type ClientListQuery,
  type StaffMember,
} from '../src/bo/client.js';
import type { ClientUnit } from '../src/db/service/client-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { ClientService } from '../src/service/client-service.js';
import { ProfileService, type ProfileActor } from '../src/service/profile-service.js';
import { agency } from './fixtures.js';
import { FakeStore } from './fake-profile-store.js';

const input = (version?: number, profile: Record<string, unknown> = {}, extra = {}) =>
  clientInputSchema(new Date(Date.UTC(2026, 9, 6))).parse({
    version,
    profile: {
      fullName: 'Karima Begum',
      dateOfBirth: '1998-03-02',
      gender: 'female',
      maritalStatus: 'never_married',
      heightCm: 160,
      religionCode: 'islam',
      currentDistrictCode: 'dhaka',
      highestDegreeCode: 'bachelors',
      occupationCode: 'student',
      ...profile,
    },
    contact: { phone: '+8801712345678' },
    ...extra,
  });
const query = (over: Partial<ClientListQuery> = {}): ClientListQuery => ({
  ...clientListQuerySchema.parse({}),
  ...over,
});

function setup() {
  const store = new FakeStore();
  const names = new Map<string, string>();
  const staff: StaffMember[] = [];
  const person = (
    name: string,
    role: 'admin' | 'agent',
    status: StaffMember['status'] = 'active',
  ) => {
    const id = randomUUID();
    names.set(id, name);
    staff.push({
      id,
      displayName: name,
      email: null,
      role,
      status,
      clientCount: 0,
      branch: null,
      phone: null,
    });
    return id;
  };
  const admin = person('Admin', 'admin');
  const abir = person('Abir', 'agent');
  const other = person('Other agent', 'agent');
  const gone = person('Disabled agent', 'agent', 'disabled');

  const calls: { viewer: string | null; filter: unknown; page: unknown }[] = [];
  let rows: ClientListItem[] = [];
  const events: string[] = [];
  const history: { profileId: string; from: string | null; to: string | null; by: string }[] = [];

  const unit: ClientUnit = {
    setBranch: async (_agencyId, accountId, branch) => {
      const member = staff.find((s) => s.id === accountId);
      if (!member) return false;
      member.branch = branch;
      return true;
    },
    branchSlugs: async () => ['gulshan', 'mirpur'],
    setWorkPhone: async (_agencyId, accountId, phone) => {
      const member = staff.find((s) => s.id === accountId);
      if (!member) return false;
      member.phone = phone;
      return true;
    },
    list: async (_agencyId, filter, viewer, page) => {
      calls.push({ viewer, filter, page });
      return rows.slice(0, page.limit + 1);
    },
    meta: async (_agencyId, profileId) => {
      const p = store.profiles.get(profileId);
      if (!p) return null;
      return {
        serviceMode: p.serviceMode,
        assignedAgent: p.assignedAgentId
          ? { id: p.assignedAgentId, displayName: names.get(p.assignedAgentId) ?? '?' }
          : null,
        owner: null,
        step: { step: 'biodata', owner: 'you', action: 'fill_biodata' },
      };
    },
    staff: async () => staff,
    staffMember: async (_agencyId, id) => staff.find((s) => s.id === id) ?? null,
    assign: async (_agencyId, profileId, agentId) => {
      const p = store.profiles.get(profileId);
      if (!p) return undefined;
      const previous = p.assignedAgentId ?? null;
      p.assignedAgentId = agentId;
      return { previous };
    },
    recordAssignment: async (_agencyId, input) => {
      history.push({ ...input });
    },
    setStatus: async (_agencyId, accountId, status) => {
      const member = staff.find((s) => s.id === accountId);
      if (!member || member.status === 'invited' || member.status === status) return false;
      member.status = status;
      return true;
    },
    activeAdmins: async () =>
      staff.filter((s) => s.role === 'admin' && s.status === 'active').length,
    handOver: async (_agencyId, from, to, by) => {
      const moved: string[] = [];
      for (const [id, p] of store.profiles) {
        if (p.assignedAgentId === from) {
          p.assignedAgentId = to;
          moved.push(id);
          history.push({ profileId: id, from, to, by });
        }
      }
      return moved;
    },
    assignments: async (_agencyId, profileId) =>
      history
        .filter((h) => h.profileId === profileId)
        .map((h, index) => ({
          id: String(index),
          at: '2026-10-06T10:00:00.000Z',
          from: h.from ? { id: h.from, displayName: names.get(h.from) ?? '?' } : null,
          to: h.to ? { id: h.to, displayName: names.get(h.to) ?? '?' } : null,
          by: { id: h.by, displayName: names.get(h.by) ?? '?' },
          reason: 'assigned' as const,
        })),
    appendEvent: async (event) => {
      events.push(event.type);
    },
  };
  const service = new ClientService(
    { inTransaction: (_agencyId, work) => work(unit) },
    new ProfileService(store.db, () => new Date('2026-10-06T10:00:00Z')),
    () => new Date('2026-10-06T10:00:00Z'),
  );
  const as = (id: string, role: ProfileActor['role']): ProfileActor => ({
    agencyId: agency,
    accountId: id,
    role,
  });
  return {
    store,
    service,
    calls,
    events,
    ids: { admin, abir, other, gone },
    staff,
    history,
    setRows: (next: ClientListItem[]) => (rows = next),
    asAdmin: as(admin, 'admin'),
    asAbir: as(abir, 'agent'),
    asOther: as(other, 'agent'),
    asMember: as(randomUUID(), 'member'),
  };
}

const rejects = (promise: Promise<unknown>, status: number, code: string) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AppError, `an AppError, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });

const row = (n: number): ClientListItem => ({
  id: randomUUID(),
  memberCode: `M000000${n}`,
  fullName: `Client ${n}`,
  status: 'active',
  serviceMode: 'assisted',
  version: 1,
  position: new Date(Date.UTC(2026, 9, 6, 12, 0, 0)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 9, 6, 12, 0, 0) - n * 60_000).toISOString(),
  assignedAgent: null,
  districtCode: null,
  hasPendingReview: false,
  verified: false,
  step: { step: 'payment', owner: 'you', action: 'set_fee' },
});

await test('only staff manage clients', async () => {
  const t = setup();
  await rejects(t.service.list(t.asMember, query()), 403, 'ROLE_FORBIDDEN');
  await rejects(t.service.create(t.asMember, input(), 'c'), 403, 'ROLE_FORBIDDEN');
  await rejects(t.service.detail(t.asMember, randomUUID()), 403, 'ROLE_FORBIDDEN');
  await rejects(t.service.assign(t.asMember, randomUUID(), null, 'c'), 403, 'ROLE_FORBIDDEN');
  await rejects(t.service.listStaff(t.asMember), 403, 'ROLE_FORBIDDEN');
});

await test("an agent's list is their own clients, whatever they ask for", async () => {
  const t = setup();
  await t.service.list(t.asAbir, query({ assignedTo: t.ids.other, q: 'karima', status: 'active' }));
  const call = t.calls[0]!;
  assert.equal(call.viewer, t.ids.abir, 'limited to their own');
  assert.deepEqual(call.filter, {
    status: 'active',
    serviceMode: undefined,
    agentId: null,
    unassignedOnly: false,
    search: 'karima',
  });
});

await test('an admin sees every client and may filter by agent or by unassigned', async () => {
  const t = setup();
  await t.service.list(t.asAdmin, query());
  await t.service.list(t.asAdmin, query({ assignedTo: t.ids.abir }));
  await t.service.list(t.asAdmin, query({ assignedTo: 'none' }));
  assert.equal(t.calls[0]?.viewer, null);
  assert.deepEqual(t.calls[1]?.filter, {
    status: undefined,
    serviceMode: undefined,
    agentId: t.ids.abir,
    unassignedOnly: false,
    search: undefined,
  });
  assert.equal((t.calls[2]?.filter as { unassignedOnly: boolean }).unassignedOnly, true);
});

await test('the list is paged: one more is asked for to know if there is a next page', async () => {
  const t = setup();
  t.setRows([row(1), row(2), row(3)]);
  const page = await t.service.list(t.asAdmin, query({ limit: 2 }));
  assert.equal((t.calls[0]?.page as { limit: number }).limit, 2);
  assert.equal(page.items.length, 2);
  assert.ok(page.next, 'there is a next page');

  t.setRows([row(1), row(2)]);
  assert.equal((await t.service.list(t.asAdmin, query({ limit: 2 }))).next, null);
  await rejects(t.service.list(t.asAdmin, query({ after: 'nonsense' })), 400, 'INVALID_REQUEST');
});

await test("the list can keep only the clients whose next move is the staff's, or the client's", async () => {
  const t = setup();
  const theirs = {
    ...row(2),
    step: { step: 'payment', owner: 'client', action: 'client_pays' },
  } as const;
  t.setRows([row(1), theirs, row(3)]);
  const mine = await t.service.list(t.asAdmin, query({ owner: 'you', limit: 20 }));
  assert.deepEqual(
    mine.items.map((i) => i.fullName),
    ['Client 1', 'Client 3'],
  );
  // The step is worked out per row, so the filter reads a wide window, not one page.
  assert.ok((t.calls[0]?.page as { limit: number }).limit > 20);
  const waiting = await t.service.list(t.asAdmin, query({ owner: 'client' }));
  assert.deepEqual(
    waiting.items.map((i) => i.fullName),
    ['Client 2'],
  );
});

await test('the list can keep only the clients with one kind of next move', async () => {
  const t = setup();
  const inOffice = {
    ...row(2),
    step: { step: 'payment', owner: 'you', action: 'client_pays' },
  } as const;
  t.setRows([row(1), inOffice, row(3)]);
  const page = await t.service.list(t.asAdmin, query({ owner: 'you', action: 'set_fee' }));
  assert.deepEqual(
    page.items.map((i) => i.fullName),
    ['Client 1', 'Client 3'],
  );
  assert.ok((t.calls[0]?.page as { limit: number }).limit > 20);
  assert.throws(() => clientListQuerySchema.parse({ action: 'dance' }));
});

await test("an agent's new client is assigned to that agent, and has no login", async () => {
  const t = setup();
  const { id, detail } = await t.service.create(t.asAbir, input(), 'req-1');
  const profile = t.store.profiles.get(id)!;
  assert.equal(profile.serviceMode, 'assisted');
  assert.equal(profile.ownerId, null);
  assert.equal(profile.assignedAgentId, t.ids.abir);
  assert.equal(profile.status, 'draft');
  assert.equal(t.store.createdBy, t.ids.abir);
  assert.equal(detail.meta.assignedAgent?.displayName, 'Abir');
  assert.equal(t.store.events.at(-1)?.type, 'client.created');
  assert.equal(t.store.events.at(-1)?.correlationId, 'req-1');
});

await test('an agent cannot hand a new client to someone else', async () => {
  const t = setup();
  const { id } = await t.service.create(
    t.asAbir,
    input(undefined, {}, { assignedAgentId: t.ids.other }),
    'c',
  );
  assert.equal(t.store.profiles.get(id)?.assignedAgentId, t.ids.abir);
});

await test("an admin's new client can be handed to an active agent or left unassigned", async () => {
  const t = setup();
  const handed = await t.service.create(
    t.asAdmin,
    input(undefined, {}, { assignedAgentId: t.ids.other }),
    'c',
  );
  assert.equal(t.store.profiles.get(handed.id)?.assignedAgentId, t.ids.other);
  const unassigned = await t.service.create(t.asAdmin, input(), 'c');
  assert.equal(t.store.profiles.get(unassigned.id)?.assignedAgentId, null);

  for (const bad of [t.ids.gone, randomUUID()]) {
    await rejects(
      t.service.create(t.asAdmin, input(undefined, {}, { assignedAgentId: bad }), 'c'),
      422,
      'AGENT_NOT_AVAILABLE',
    );
  }
});

await test("an agent reaches only their own clients; another agent's are not found", async () => {
  const t = setup();
  const { id } = await t.service.create(t.asAbir, input(), 'c');
  await t.service.detail(t.asAbir, id);
  await t.service.detail(t.asAdmin, id);
  await rejects(t.service.detail(t.asOther, id), 404, 'PROFILE_NOT_FOUND');
  await rejects(t.service.save(t.asOther, id, input(1)), 404, 'PROFILE_NOT_FOUND');
  await rejects(t.service.submit(t.asOther, id, 1, 'c'), 404, 'PROFILE_NOT_FOUND');
  await rejects(t.service.cancelPending(t.asOther, id, 'c'), 404, 'PROFILE_NOT_FOUND');
  await rejects(t.service.changeStatus(t.asOther, id, 'closed', 1, 'c'), 404, 'PROFILE_NOT_FOUND');
});

await test("staff edit a client's draft and send it: it goes live at once and the admins are told", async () => {
  const t = setup();
  const { id, detail } = await t.service.create(t.asAbir, input(), 'c');

  const saved = await t.service.save(
    t.asAbir,
    id,
    input(detail.state.profile!.version, { aboutMe: 'Hello' }),
  );
  assert.equal(saved.state.profile?.data.profile?.aboutMe, 'Hello');

  // Owner decision 13 December 2026: a client staff made needs no second person's review.
  const sent = await t.service.submit(t.asAbir, id, saved.state.profile!.version, 'c');
  assert.equal(sent.state.profile?.status, 'active');
  assert.equal(sent.state.pendingReview, null);
  assert.equal(t.store.reviews.length, 1);
  assert.equal(t.store.reviews[0]?.kind, 'initial_submission');
  assert.equal(t.store.reviews[0]?.status, 'approved', 'kept in the history as already approved');
  assert.equal(t.store.reviews[0]?.submittedBy, t.ids.abir);
  assert.deepEqual(t.store.clientAdded, [{ profileId: id, by: t.ids.abir }]);
  assert.deepEqual(
    t.store.events.slice(-2).map((e) => e.type),
    ['profile.submitted', 'profile.approved'],
  );

  // Nothing waits, so there is nothing to withdraw, and it cannot be sent again.
  await rejects(t.service.cancelPending(t.asAbir, id, 'c'), 404, 'NO_PENDING_REVIEW');
  await rejects(
    t.service.submit(t.asAbir, id, sent.state.profile!.version, 'c'),
    409,
    'PROFILE_STATE_INVALID',
  );
});

await test('staff may publish and change a client with no height or district, but nothing else may be empty', async () => {
  const t = setup();
  const none = { heightCm: null, currentDistrictCode: null };
  const { id, detail } = await t.service.create(t.asAbir, input(undefined, none), 'c');
  const live = await t.service.submit(t.asAbir, id, detail.state.profile!.version, 'c');
  assert.equal(live.state.profile?.status, 'active');

  const version = live.state.profile!.version;
  const edit = input(version, { ...none, aboutMe: 'Hello' });
  const changed = await t.service.requestEdit(t.asAbir, id, edit, 'c');
  assert.equal(changed.state.profile?.data.profile?.aboutMe, 'Hello');

  const noDegree = input(undefined, { highestDegreeCode: null });
  const other = await t.service.create(t.asAbir, noDegree, 'c');
  await rejects(
    t.service.submit(t.asAbir, other.id, other.detail.state.profile!.version, 'c'),
    422,
    'PROFILE_INCOMPLETE',
  );
});

await test("staff change a published client's biodata directly, recorded as an approved change", async () => {
  const t = setup();
  const { id, detail } = await t.service.create(t.asAbir, input(), 'c');
  const live = await t.service.submit(t.asAbir, id, detail.state.profile!.version, 'c');
  const version = live.state.profile!.version;

  await rejects(t.service.save(t.asAbir, id, input(version)), 409, 'PROFILE_EDIT_REQUIRES_REVIEW');
  const changed = await t.service.requestEdit(t.asAbir, id, input(version, { heightCm: 165 }), 'c');
  assert.equal(changed.state.profile?.status, 'active');
  assert.equal(changed.state.pendingReview, null);
  assert.equal(changed.state.profile?.data.profile?.heightCm, 165, 'applied at once');
  const change = t.store.reviews.at(-1);
  assert.equal(change?.kind, 'field_update');
  assert.equal(change?.status, 'approved');
  assert.deepEqual(change?.proposedChanges, { profile: { heightCm: 165 } });
  assert.equal(t.store.clientAdded.length, 1, 'a change does not announce a new client again');

  await rejects(
    t.service.requestEdit(
      t.asAbir,
      id,
      input(changed.state.profile!.version, { heightCm: 165 }),
      'c',
    ),
    422,
    'NO_CHANGES',
  );
  await rejects(
    t.service.requestEdit(t.asAbir, id, input(version, { heightCm: 170 }), 'c'),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
});

await test('staff may only fill in the draft of a member who runs their own profile, never send or change a live one', async () => {
  const t = setup();
  const member = randomUUID();
  const own = t.store.addAndGet(member, t.ids.abir);

  // They can look at it, because it is assigned to them.
  const detail = await t.service.detail(t.asAbir, own);
  assert.equal(detail.meta.serviceMode, 'self_service');
  // While it is a draft they may fill it in for the member (spec G4 v1: the member sent a file), which the member
  // is told about; sending it stays the member's own step.
  await t.service.save(t.asAbir, own, input(1), 'c');
  assert.equal(t.store.events.at(-1)?.type, 'profile.filled_by_staff');
  await rejects(t.service.submit(t.asAbir, own, 2, 'c'), 403, 'PROFILE_SELF_SERVICE');
  await rejects(t.service.requestEdit(t.asAbir, own, input(1), 'c'), 403, 'PROFILE_SELF_SERVICE');
  await rejects(t.service.cancelPending(t.asAbir, own, 'c'), 403, 'PROFILE_SELF_SERVICE');
  // Once it is live, what it says is the member's alone.
  t.store.profiles.get(own)!.status = 'active';
  await rejects(t.service.save(t.asAdmin, own, input(2)), 403, 'PROFILE_SELF_SERVICE');
});

await test('a profile can be moved between its live states, but not while a review waits, and closed is final', async () => {
  const t = setup();
  const own = t.store.addAndGet(randomUUID(), t.ids.abir);
  const profile = t.store.profiles.get(own)!;
  profile.status = 'active';
  profile.version = 5;

  let state = await t.service.changeStatus(t.asAbir, own, 'paused', 5, 'c');
  assert.equal(state.state.profile?.status, 'paused');
  assert.equal(t.store.events.at(-1)?.type, 'profile.status_changed');
  state = await t.service
    .changeStatus(t.asAbir, own, 'matched', profile.version, 'c')
    .catch((e) => e);
  // paused cannot go straight to matched.
  assert.ok(state instanceof AppError);
  assert.equal((state as AppError).code, 'STATUS_CHANGE_NOT_ALLOWED');

  const reactivated = await t.service.changeStatus(t.asAbir, own, 'active', profile.version, 'c');
  assert.equal(reactivated.state.profile?.status, 'active');
  const closed = await t.service.changeStatus(t.asAbir, own, 'closed', profile.version, 'c');
  assert.equal(closed.state.profile?.status, 'closed');
  await rejects(
    t.service.changeStatus(t.asAbir, own, 'active', profile.version, 'c'),
    409,
    'STATUS_CHANGE_NOT_ALLOWED',
  );

  profile.status = 'pending_review';
  await rejects(
    t.service.changeStatus(t.asAdmin, own, 'closed', profile.version, 'c'),
    409,
    'STATUS_CHANGE_NOT_ALLOWED',
  );
});

await test('a status change made against an out-of-date page is refused', async () => {
  const t = setup();
  const own = t.store.addAndGet(randomUUID(), t.ids.abir);
  const profile = t.store.profiles.get(own)!;
  profile.status = 'active';
  await rejects(
    t.service.changeStatus(t.asAbir, own, 'paused', profile.version - 1, 'c'),
    409,
    'PROFILE_VERSION_CONFLICT',
  );
  assert.equal(profile.status, 'active');
});

await test('only an admin hands a client to an agent, to an active one, or takes them back', async () => {
  const t = setup();
  const { id } = await t.service.create(t.asAbir, input(), 'c');

  await rejects(t.service.assign(t.asAbir, id, t.ids.other, 'c'), 403, 'ROLE_FORBIDDEN');
  assert.equal(t.store.profiles.get(id)?.assignedAgentId, t.ids.abir);

  const moved = await t.service.assign(t.asAdmin, id, t.ids.other, 'c');
  assert.equal(moved.meta.assignedAgent?.displayName, 'Other agent');
  assert.equal(t.events.at(-1), 'profile.assigned');
  // The first agent no longer reaches it; the new one does.
  await rejects(t.service.detail(t.asAbir, id), 404, 'PROFILE_NOT_FOUND');
  await t.service.detail(t.asOther, id);

  const freed = await t.service.assign(t.asAdmin, id, null, 'c');
  assert.equal(freed.meta.assignedAgent, null);

  await rejects(t.service.assign(t.asAdmin, id, t.ids.gone, 'c'), 422, 'AGENT_NOT_AVAILABLE');
  await rejects(t.service.assign(t.asAdmin, id, randomUUID(), 'c'), 422, 'AGENT_NOT_AVAILABLE');
  await rejects(
    t.service.assign(t.asAdmin, randomUUID(), t.ids.other, 'c'),
    404,
    'PROFILE_NOT_FOUND',
  );
});

await test('the list of staff an admin can choose from', async () => {
  const t = setup();
  const staff = await t.service.listStaff(t.asAdmin);
  assert.deepEqual(
    staff.map((s) => s.displayName),
    ['Admin', 'Abir', 'Other agent', 'Disabled agent'],
  );
  await rejects(t.service.listStaff(t.asAbir), 403, 'ROLE_FORBIDDEN');
});

await test('a profile that stops being published takes its waiting requests with it, and says why', async () => {
  const t = setup();
  const own = t.store.addAndGet(randomUUID(), t.ids.abir);
  const profile = t.store.profiles.get(own)!;
  profile.status = 'active';
  profile.version = 5;

  await t.service.changeStatus(t.asAbir, own, 'paused', 5, 'c');
  assert.deepEqual(t.store.withdrawn, [{ profileId: own, reason: 'unavailable' }]);
  // Coming back changes nothing about requests: they stay withdrawn and can be asked again.
  await t.service.changeStatus(t.asAbir, own, 'active', profile.version, 'c');
  assert.equal(t.store.withdrawn.length, 1);
  await t.service.changeStatus(t.asAbir, own, 'matched', profile.version, 'c');
  assert.deepEqual(t.store.withdrawn.at(-1), { profileId: own, reason: 'matched' });
  // Moving between states that are not published does not do it again.
  await t.service.changeStatus(t.asAbir, own, 'closed', profile.version, 'c');
  assert.equal(t.store.withdrawn.length, 2);
});

await test('an admin turns staff off and on, but not themselves and not the last admin', async () => {
  const t = setup();
  const second = randomUUID();
  t.staff.push({
    id: second,
    displayName: 'Second admin',
    email: null,
    role: 'admin',
    status: 'active',
    clientCount: 0,
    branch: null,
    phone: null,
  });
  await rejects(
    t.service.setStaffStatus(t.asAbir, t.ids.other, 'disabled', 'c'),
    403,
    'ROLE_FORBIDDEN',
  );
  await rejects(
    t.service.setStaffStatus(t.asAdmin, t.ids.admin, 'disabled', 'c'),
    409,
    'CANNOT_DISABLE_SELF',
  );
  await rejects(
    t.service.setStaffStatus(t.asAdmin, randomUUID(), 'disabled', 'c'),
    404,
    'STAFF_NOT_FOUND',
  );

  const off = await t.service.setStaffStatus(t.asAdmin, t.ids.abir, 'disabled', 'c');
  assert.equal(off.status, 'disabled');
  assert.ok(t.events.includes('staff.disabled'));
  const on = await t.service.setStaffStatus(t.asAdmin, t.ids.abir, 'active', 'c');
  assert.equal(on.status, 'active');
  assert.ok(t.events.includes('staff.enabled'));
  // The same again changes nothing and is not an event.
  const count = t.events.length;
  await t.service.setStaffStatus(t.asAdmin, t.ids.abir, 'active', 'c');
  assert.equal(t.events.length, count);

  // With two active admins one can be turned off; the other then cannot.
  await t.service.setStaffStatus(t.asAdmin, second, 'disabled', 'c');
  const asSecond = { agencyId: agency, accountId: second, role: 'admin' as const };
  await t.service.setStaffStatus(t.asAdmin, second, 'active', 'c');
  await t.service.setStaffStatus(asSecond, t.ids.admin, 'disabled', 'c');
  await rejects(
    t.service.setStaffStatus(asSecond, second, 'disabled', 'c'),
    409,
    'CANNOT_DISABLE_SELF',
  );
});

await test('handing over takes every client of an agent to another and keeps the history', async () => {
  const t = setup();
  const a = t.store.addAndGet(randomUUID(), t.ids.abir);
  const b = t.store.addAndGet(randomUUID(), t.ids.abir);
  const c = t.store.addAndGet(randomUUID(), t.ids.other);

  await rejects(t.service.handOver(t.asAbir, t.ids.abir, t.ids.other, 'c'), 403, 'ROLE_FORBIDDEN');
  await rejects(
    t.service.handOver(t.asAdmin, t.ids.abir, t.ids.abir, 'c'),
    422,
    'AGENT_NOT_AVAILABLE',
  );
  await rejects(
    t.service.handOver(t.asAdmin, t.ids.abir, t.ids.gone, 'c'),
    422,
    'AGENT_NOT_AVAILABLE',
  );
  await rejects(
    t.service.handOver(t.asAdmin, randomUUID(), t.ids.other, 'c'),
    404,
    'STAFF_NOT_FOUND',
  );

  const done = await t.service.handOver(t.asAdmin, t.ids.abir, t.ids.other, 'c');
  assert.equal(done.moved, 2);
  assert.equal(t.store.profiles.get(a)?.assignedAgentId, t.ids.other);
  assert.equal(t.store.profiles.get(b)?.assignedAgentId, t.ids.other);
  assert.equal(t.store.profiles.get(c)?.assignedAgentId, t.ids.other);
  assert.ok(t.events.includes('staff.handed_over'));
  const trail = await t.service.assignments(t.asAdmin, a);
  assert.deepEqual(
    trail.map((r) => [r.from?.id, r.to?.id]),
    [[t.ids.abir, t.ids.other]],
  );

  // To nobody is allowed, and nobody has nothing left to move.
  assert.equal((await t.service.handOver(t.asAdmin, t.ids.other, null, 'c')).moved, 3);
  assert.equal((await t.service.handOver(t.asAdmin, t.ids.other, null, 'c')).moved, 0);
});

await test('an assignment is recorded once, and only the agent who looks after the client or an admin reads the history', async () => {
  const t = setup();
  const own = t.store.addAndGet(randomUUID(), t.ids.abir);
  await t.service.assign(t.asAdmin, own, t.ids.other, 'c');
  // The same choice again is not a change.
  await t.service.assign(t.asAdmin, own, t.ids.other, 'c');
  const trail = await t.service.assignments(t.asAdmin, own);
  assert.equal(trail.length, 1);
  assert.deepEqual([trail[0]?.from?.id, trail[0]?.to?.id], [t.ids.abir, t.ids.other]);
  // The new agent reads it; the one who had the client does not any more.
  const asOther = { agencyId: agency, accountId: t.ids.other, role: 'agent' as const };
  assert.equal((await t.service.assignments(asOther, own)).length, 1);
  await rejects(t.service.assignments(t.asAbir, own), 404, 'PROFILE_NOT_FOUND');
  await rejects(t.service.assignments(t.asMember, own), 403, 'ROLE_FORBIDDEN');
});

await test('an admin sets the office a staff member works at, only to an office the agency has', async () => {
  const t = setup();
  await rejects(
    t.service.setStaffBranch(t.asAbir, t.ids.abir, 'gulshan', 'c'),
    403,
    'ROLE_FORBIDDEN',
  );
  const set = await t.service.setStaffBranch(t.asAdmin, t.ids.abir, 'gulshan', 'c');
  assert.equal(set.branch, 'gulshan');
  assert.equal(t.events.at(-1), 'staff.branch_changed');
  await rejects(
    t.service.setStaffBranch(t.asAdmin, t.ids.abir, 'nowhere', 'c'),
    400,
    'BRANCH_NOT_FOUND',
  );
  const cleared = await t.service.setStaffBranch(t.asAdmin, t.ids.abir, null, 'c');
  assert.equal(cleared.branch, null);
  await rejects(
    t.service.setStaffBranch(t.asAdmin, randomUUID(), null, 'c'),
    404,
    'STAFF_NOT_FOUND',
  );
});

await test("an admin sets a staff member's work number, stored as an international number", async () => {
  const t = setup();
  await rejects(
    t.service.setStaffPhone(t.asAbir, t.ids.abir, '01712345678', 'c'),
    403,
    'ROLE_FORBIDDEN',
  );
  const set = await t.service.setStaffPhone(t.asAdmin, t.ids.abir, '01712-345678', 'c');
  assert.equal(set.phone, '+8801712345678');
  assert.equal(t.events.at(-1), 'staff.work_phone_changed');
  await rejects(
    t.service.setStaffPhone(t.asAdmin, t.ids.abir, 'call me', 'c'),
    400,
    'PHONE_INVALID',
  );
  assert.equal((await t.service.setStaffPhone(t.asAdmin, t.ids.abir, null, 'c')).phone, null);
});
