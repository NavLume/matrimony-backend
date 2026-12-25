import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import type { Account } from '../src/bo/identity.js';
import {
  addMonths,
  attentionOf,
  bdMonth,
  clientFees,
  lastDay,
  statementOf,
  type PlatformSettlement,
  monthBefore,
  platformSettlementSchema,
  type FeeRows,
  type PlatformMonth,
  type PlatformPayment,
  type PlatformOperatorSecrets,
  type PlatformStanding,
} from '../src/super-admin/bo/platform.js';
import type { PlatformSession } from '../src/super-admin/cache/platform-session-repository.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/controller/app.js';
import type { PlatformRoutes } from '../src/super-admin/controller/platform-controller.js';
import { AppError } from '../src/exception/app-error.js';
import { PlatformAuthProcess } from '../src/super-admin/process/platform-auth-process.js';
import { PasswordHasher } from '../src/security/password-hasher.js';
import { PlatformService } from '../src/super-admin/service/platform-service.js';
import {
  account,
  agency,
  authFor,
  env,
  otherAgency,
  unusedAccess,
  unusedCandidates,
  unusedClients,
  unusedConnections,
  unusedCvs,
  unusedInvitations,
  unusedLive,
  unusedMatches,
  unusedPhotos,
  unusedProfiles,
  unusedReviews,
} from './fixtures.js';

const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === code;

const month = (over: Partial<PlatformMonth> = {}): PlatformMonth => ({
  month: '2026-12',
  visits: 0,
  leads: 0,
  newClients: 0,
  collected: 0,
  share: 0,
  received: 0,
  matches: 0,
  given: 0,
  ...over,
});
const standing = (over: Partial<PlatformStanding> = {}): PlatformStanding => ({
  clients: 0,
  fromLead: 0,
  online: 0,
  office: 0,
  withLogin: 0,
  live: 0,
  verified: 0,
  suggested: 0,
  introduced: 0,
  met: 0,
  matched: 0,
  agreed: 0,
  collected: 0,
  officePaid: 0,
  share: 0,
  toCome: 0,
  received: 0,
  outstanding: 0,
  given: 0,
  leads: 0,
  leadsClient: 0,
  leadsPaid: 0,
  leadsRemaining: 0,
  leadsMatched: 0,
  admins: 1,
  agents: 1,
  leadsLate: 0,
  leadsUnlinked: 0,
  claimsWaiting: 0,
  oldestClaimAt: null,
  lastStaffAt: '2026-12-24T00:00:00Z',
  ...over,
});

void test('what needs a look: quiet staff, late leads, waiting proofs', () => {
  const now = new Date('2026-12-24T06:00:00Z');
  const kinds = (s: Partial<PlatformStanding>) =>
    attentionOf({ id: 'a', status: 'active' }, standing(s), now).map((i) => [i.kind, i.value]);
  assert.deepEqual(kinds({}), []);
  assert.deepEqual(kinds({ lastStaffAt: '2026-12-20T00:00:00Z', leadsLate: 2 }), [
    ['staff_quiet', 4],
    ['leads_late', 2],
  ]);
  assert.deepEqual(kinds({ claimsWaiting: 3, oldestClaimAt: '2026-12-24T01:00:00Z' }), []);
  assert.deepEqual(kinds({ claimsWaiting: 3, oldestClaimAt: '2026-12-21T01:00:00Z' }), [
    ['claims_waiting', 3],
  ]);
  assert.deepEqual(
    attentionOf({ id: 'a', status: 'suspended' }, standing({ leadsLate: 9 }), now).map(
      (i) => i.kind,
    ),
    ['suspended'],
  );
});

void test('months follow Bangladesh time and add up across agencies', () => {
  assert.equal(bdMonth(new Date('2026-12-31T19:00:00Z')), '2027-01');
  assert.equal(monthBefore('2026-01', 1), '2025-12');
  assert.equal(lastDay('2028-02'), '2028-02-29');
  assert.deepEqual(addMonths([[month({ leads: 2, share: 5 })], [month({ leads: 3 })]]), [
    month({ leads: 5, share: 5 }),
  ]);
  assert.deepEqual(addMonths([]), []);
});

void test('an agency this server does not host is not found, before the database is asked', async () => {
  const unused = async () => assert.fail('reached the database');
  const service = new PlatformService(
    {
      agency: unused,
      summary: unused,
      leads: unused,
      clients: unused,
      money: unused,
      paymentFile: unused,
      fileOpened: unused,
      staff: unused,
      activity: unused,
      change: unused,
      auditLog: unused,
      listViewed: unused,
      checks: unused,
      people: unused,
      payments: unused,
      settlements: unused,
      addSettlement: unused,
      cancelSettlement: unused,
    },
    [agency],
    { get: unused },
  );
  await assert.rejects(service.agency(otherAgency, {}), refused(404, 'AGENCY_NOT_FOUND'));
});

void test('a receipt is logged before it is shown, and one that is missing is neither', async () => {
  const steps: string[] = [];
  const db = {
    paymentFile: async (_agency: string, id: string) =>
      id === 'cash' ? null : { key: id, mime: 'image/png', label: 'M0000001 R-000004' },
    fileOpened: async (...args: unknown[]) => steps.push(args.join(' ')),
  } as unknown as ConstructorParameters<typeof PlatformService>[0];
  const service = new PlatformService(db, [agency], {
    get: async (key) => (key === 'kept' ? Buffer.from('x') : null),
  });
  const me = { id: 'op', email: 'a@b.test', displayName: 'A' };
  for (const id of ['cash', 'lost'])
    await assert.rejects(
      service.paymentFile(me, agency, id, 'r'),
      refused(404, 'PAYMENT_FILE_NOT_FOUND'),
    );
  assert.deepEqual(steps, []);
  assert.equal((await service.paymentFile(me, agency, 'kept', 'r')).mime, 'image/png');
  assert.deepEqual(steps, [`${agency} op M0000001 R-000004 r`]);
  await assert.rejects(
    service.paymentFile(me, otherAgency, 'kept', 'r'),
    refused(404, 'AGENCY_NOT_FOUND'),
  );
});

void test('money the agency paid us: not from a day to come, and cancelled only once', async () => {
  const db = {
    agency: async () => ({ id: agency }),
    addSettlement: async () => assert.fail('reached the database'),
    cancelSettlement: async () => false,
  } as unknown as ConstructorParameters<typeof PlatformService>[0];
  // 23:30 on 24 December in Dhaka, already the 25th an hour later.
  const service = new PlatformService(
    db,
    [agency],
    { get: async () => null },
    () => new Date('2026-12-24T17:30:00Z'),
  );
  const me = { id: 'op', email: 'a@b.test', displayName: 'A' };
  const input = { amount: 5, method: 'bank' as const, reference: null, note: null };
  await assert.rejects(
    service.addSettlement(me, agency, { ...input, paidOn: '2026-12-25' }, 'r'),
    refused(400, 'INVALID_REQUEST'),
  );
  await assert.rejects(
    service.cancelSettlement(me, agency, 's', 'Typed twice', 'r'),
    refused(404, 'SETTLEMENT_NOT_FOUND'),
  );
  for (const bad of [{ amount: 0 }, { amount: 1.5 }, { method: 'gold' }, { paidOn: '2026-02-30' }])
    assert.equal(
      platformSettlementSchema.safeParse({ ...input, paidOn: '2026-12-24', ...bad }).success,
      false,
    );
});

void test('the months of an account add up, and a month to come has no statement', async () => {
  const paid = (paidOn: string, amount: number, cancelled = false) =>
    ({ id: paidOn, paidOn, amount, cancelled, memberCode: 'M1' }) as PlatformPayment;
  const gave = (paidOn: string, amount: number, wrong = false) =>
    ({
      ...{ id: paidOn, paidOn, amount, method: 'bank', reference: null },
      cancelled: wrong ? { at: '', by: '', reason: '' } : null,
    }) as PlatformSettlement;
  // 30 % of 105, 210 and 315 is 31.5, 63 and 94.5: taken month by month the halves would add up wrong.
  const payments = [
    paid('2026-12-01', 105),
    paid('2026-11-30', 60),
    paid('2026-11-02', 45),
    paid('2026-11-02', 999, true),
    paid('2026-10-31', 105),
  ];
  const settlements = [gave('2026-11-15', 80), gave('2026-11-16', 5, true)];
  const months = ['2026-10', '2026-11', '2026-12'].map((m) =>
    statementOf(m, payments, settlements),
  );
  assert.deepEqual(
    months.map((m) => [m.opening, m.collected, m.share, m.received, m.closing]),
    [
      [0, 105, 32, 0, 32],
      [32, 105, 31, 80, -17],
      [-17, 105, 32, 0, 15],
    ],
  );
  assert.deepEqual(
    months[1]!.payments.map((p) => p.paidOn),
    ['2026-11-02', '2026-11-30'],
  );
  assert.equal(months[1]!.settlements.length, 1);

  const db = {
    agency: async () => ({ id: agency, name: 'MSBD', hostname: 'msbd.test' }),
    payments: async () => payments,
    settlements: async () => settlements,
  } as unknown as ConstructorParameters<typeof PlatformService>[0];
  // Already January in Dhaka.
  const service = new PlatformService(
    db,
    [agency],
    { get: async () => null },
    () => new Date('2026-12-31T19:00:00Z'),
  );
  assert.equal((await service.statement(agency, {})).month, '2027-01');
  assert.equal((await service.statement(agency, { month: '2026-12' })).running, false);
  await assert.rejects(
    service.statement(agency, { month: '2027-02' }),
    refused(400, 'INVALID_REQUEST'),
  );
  await assert.rejects(service.statement(otherAgency, {}), refused(404, 'AGENCY_NOT_FOUND'));
});

void test('the money of the test agency is never added to the real one', async () => {
  const db = {
    summary: async (id: string) => ({
      agency: { id, isTest: id === otherAgency },
      latest: [],
      months: [month({ collected: 100, share: 30 })],
      standing: { share: 30, lastStaffAt: null, oldestClaimAt: null },
    }),
    settlements: async () => [],
  } as unknown as ConstructorParameters<typeof PlatformService>[0];
  const service = new PlatformService(db, [agency, otherAgency], { get: async () => null });
  const overview = await service.overview({});
  assert.equal(overview.agencies.length, 2);
  assert.equal(overview.agencies[1]!.month.share, 30);
  assert.equal(overview.months[0]!.share, 30);
});

void test('turning an agency off needs its address typed; the reason goes to the log', async () => {
  const changes: unknown[][] = [];
  const row = {
    id: agency,
    name: 'MSBD',
    hostname: 'msbd.test',
    status: 'active' as const,
    appCode: null,
    chatEnabled: true,
    isTest: false,
    createdAt: '2026-01-01T00:00:00Z',
  };
  const db = {
    agency: async () => row,
    change: async (...args: unknown[]) => {
      changes.push(args);
      return true;
    },
  } as unknown as ConstructorParameters<typeof PlatformService>[0];
  const service = new PlatformService(db, [agency], { get: async () => null });
  const me = { id: 'op', email: 'a@b.test', displayName: 'A' };
  await assert.rejects(
    service.setStatus(me, agency, { status: 'suspended', reason: 'Unpaid bill' }, 'r'),
    refused(400, 'INVALID_REQUEST'),
  );
  assert.equal(changes.length, 0);
  await service.setStatus(
    me,
    agency,
    { status: 'suspended', reason: 'Unpaid bill', confirm: 'MSBD.test' },
    'r',
  );
  assert.deepEqual(changes[0], [
    agency,
    { status: 'suspended' },
    { operatorId: 'op', action: 'agency.suspended', reason: 'Unpaid bill', requestId: 'r' },
  ]);
});

// ---- signing in --------------------------------------------------------------------------------
const PASSWORD = 'a long enough one';
async function signInSetup() {
  const hasher = new PasswordHasher({ memory: 64, passes: 1, parallelism: 1 });
  const operator: PlatformOperatorSecrets = {
    id: '44444444-4444-4444-8444-444444444444',
    email: 'owner@example.com',
    displayName: 'Owner',
    passwordHash: await hasher.hash(PASSWORD),
  };
  const state = { signedIn: 0, gone: false };
  const kept = new Map<string, PlatformSession>();
  const hits = new Map<string, number>();
  const process = new PlatformAuthProcess(
    {
      operatorByEmail: async (email) => (email === operator.email ? { ...operator } : null),
      operatorById: async (id) => (id === operator.id && !state.gone ? { ...operator } : null),
      signedIn: async () => void (state.signedIn += 1),
      setPassword: async (_id, hash) => void (operator.passwordHash = hash),
    },
    {
      put: async (id, session) => void kept.set(id, session),
      get: async (id) => kept.get(id) ?? null,
      touch: async () => {},
      remove: async (id) => void kept.delete(id),
      removeAll: async () => kept.clear(),
    },
    {
      peek: async (name) => ({ count: hits.get(name) ?? 0, retryAfter: 900 }),
      hit: async (name) => {
        hits.set(name, (hits.get(name) ?? 0) + 1);
        return { count: hits.get(name)!, retryAfter: 900 };
      },
      clear: async (name) => void hits.delete(name),
    },
    hasher,
    28800,
  );
  return { process, operator, state, kept };
}

void test('signing in: the password alone, kept in the log, and out at once when turned off', async () => {
  const { process, operator, state, kept } = await signInSetup();
  for (const [email, password] of [
    ['nobody@example.com', PASSWORD],
    [operator.email, 'wrong'],
  ] as const)
    await assert.rejects(
      process.login({ email, password }, 'r'),
      refused(401, 'INVALID_CREDENTIALS'),
    );
  assert.deepEqual([state.signedIn, kept.size], [0, 0]);
  const me = { id: operator.id, email: operator.email, displayName: 'Owner' };
  const done = await process.login({ email: operator.email, password: PASSWORD }, 'r');
  assert.deepEqual(done.operator, me);
  assert.equal(state.signedIn, 1);
  assert.ok(!kept.has(done.sessionId), 'kept only as a digest');
  assert.deepEqual(await process.authenticate(done.sessionId), me);
  state.gone = true;
  await assert.rejects(process.authenticate(done.sessionId), refused(401, 'SESSION_INVALID'));
});

void test('five wrong passwords pause signing in', async () => {
  const { process, operator } = await signInSetup();
  for (let i = 0; i < 5; i += 1)
    await assert.rejects(process.login({ email: operator.email, password: 'wrong' }, 'r'));
  await assert.rejects(
    process.login({ email: operator.email, password: PASSWORD }, 'r'),
    refused(429, 'TOO_MANY_ATTEMPTS'),
  );
});

void test('a new password ends the other sessions', async () => {
  const { process, operator } = await signInSetup();
  const { sessionId } = await process.login({ email: operator.email, password: PASSWORD }, 'r');
  const me = await process.authenticate(sessionId);
  await assert.rejects(
    process.changePassword(me, { currentPassword: 'no', newPassword: 'another long one' }, 'r'),
    refused(400, 'CURRENT_PASSWORD_WRONG'),
  );
  const next = await process.changePassword(
    me,
    { currentPassword: PASSWORD, newPassword: 'another long one' },
    'r',
  );
  await assert.rejects(process.authenticate(sessionId), refused(401, 'SESSION_INVALID'));
  assert.equal((await process.authenticate(next.sessionId)).id, me.id);
});

// ---- the routes --------------------------------------------------------------------------------
const ROUTES = [
  ['GET', 'overview'],
  ['GET', `agencies/${agency}`],
  ['GET', `agencies/${agency}/leads`],
  ['GET', `agencies/${agency}/money`],
  ['GET', `agencies/${agency}/clients`],
  ['GET', `agencies/${agency}/payments/${otherAgency}/file`],
  ['GET', `agencies/${agency}/dues`],
  ['POST', `agencies/${agency}/settlements`],
  ['POST', `agencies/${agency}/settlements/${otherAgency}/cancel`],
  ['GET', `agencies/${agency}/staff`],
  ['GET', `agencies/${agency}/activity`],
  ['PUT', `agencies/${agency}/status`],
  ['PUT', `agencies/${agency}/chat`],
  ['PUT', 'auth/password'],
  ['GET', 'audit'],
  ['GET', 'checks'],
  ['GET', `agencies/${agency}/statement`],
] as const;

async function appWith(role: Account['role'], platformHost: string | undefined = 'console.test') {
  const reached: string[] = [];
  const redis = {
    defineCommand: () => {},
    rateLimit: (...args: unknown[]) =>
      (args.at(-1) as (err: null, value: number[]) => void)(null, [1, 60000]),
  } as unknown as Redis;
  const good = randomBytes(32).toString('base64url');
  const service = new Proxy({} as PlatformRoutes['service'], {
    get: (_target, name) => async () => {
      reached.push(String(name));
      return {};
    },
  });
  const app = await buildApp({
    config: loadConfig({ ...env, ...(platformHost && { PLATFORM_HOST: platformHost }) }),
    logger: pino({ level: 'silent' }),
    redis,
    ready: async () => {},
    profiles: unusedProfiles,
    photos: unusedPhotos,
    cvs: unusedCvs,
    live: unusedLive,
    reviews: unusedReviews,
    clients: unusedClients,
    candidates: unusedCandidates,
    matches: unusedMatches,
    connections: unusedConnections,
    invitations: unusedInvitations,
    registrations: { signInMethods: async () => null },
    identities: {
      tenant: async (host) => {
        if (host !== 'localhost') throw new AppError(404, 'TENANT_NOT_FOUND');
        return {
          id: agency,
          hostname: host,
          name: 'MSBD',
          locale: 'bn',
          publicConfig: { branches: [], successStories: [] },
        };
      },
    },
    auth: authFor(async () => ({ ...account, role })),
    access: unusedAccess,
    platform: {
      service,
      auth: {
        login: async () => ({
          sessionId: good,
          operator: { id: account.id, email: 'owner@example.com', displayName: 'Owner' },
        }),
        logout: async () => {},
        changePassword: async () => ({ sessionId: good }),
        authenticate: async (id) => {
          if (id !== good) throw new AppError(401, 'SESSION_INVALID');
          return { id: account.id, email: 'owner@example.com', displayName: 'Owner' };
        },
      },
    },
  });
  return { app, reached, good };
}

await test('no agency account of any role reaches a platform route', async () => {
  for (const role of ['admin', 'agent', 'member', 'guardian'] as const) {
    const { app, reached } = await appWith(role);
    for (const [method, path] of ROUTES)
      for (const [host, status] of [
        ['localhost', 404],
        ['console.test', 401],
      ] as const) {
        const response = await app.inject({
          method,
          url: `/api/v1/platform/${path}`,
          headers: {
            host,
            origin: `http://${host}`,
            authorization: 'Bearer valid.jwt.token',
            cookie: `matrimony-session=${randomBytes(32).toString('base64url')}`,
          },
        });
        assert.equal(response.statusCode, status, `${role} ${method} ${path} on ${host}`);
      }
    assert.deepEqual(reached, []);
    await app.close();
  }
});

await test('a signed-in operator reaches the panel, and only on its own address and pages', async () => {
  const { app, reached, good } = await appWith('admin');
  const call = (method: 'GET' | 'PUT', path: string, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url: `/api/v1/${path}`,
      headers: { host: 'console.test', cookie: `matrimony-platform=${good}`, ...headers },
      ...(method === 'PUT' && { payload: { enabled: false, reason: 'Too many reports' } }),
    });
  assert.equal((await call('GET', 'platform/overview')).statusCode, 200);
  assert.equal((await call('GET', 'platform/overview', { host: 'localhost' })).statusCode, 404);
  const chat = `platform/agencies/${agency}/chat`;
  assert.equal((await call('PUT', chat)).statusCode, 403, 'no origin');
  assert.equal((await call('PUT', chat, { origin: 'http://localhost' })).statusCode, 403);
  assert.equal((await call('PUT', chat, { origin: 'http://console.test' })).statusCode, 200);
  assert.deepEqual(reached, ['overview', 'setChat']);
  // A page that names people is shown only once who opened it is kept.
  const pages = ['clients', 'leads', 'money', 'statement', 'activity'];
  for (const page of pages)
    assert.equal((await call('GET', `platform/agencies/${agency}/${page}`)).statusCode, 200);
  assert.equal((await call('GET', `platform/agencies/${agency}`)).statusCode, 200);
  assert.deepEqual(
    reached.slice(2),
    [...pages, 'agency'].flatMap((page) => ['listViewed', page]),
  );
  // The panel's session is nothing on an agency's routes, on either address.
  assert.equal((await call('GET', 'me')).statusCode, 404);
  assert.equal((await call('GET', 'me', { host: 'localhost' })).statusCode, 401);
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/platform/auth/login',
    headers: { host: 'console.test', origin: 'http://console.test' },
    payload: { email: 'owner@example.com', password: 'x' },
  });
  const cookie = String(login.headers['set-cookie']);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  await app.close();
});

await test('each client with their fees: by name, paid or not, and which month lists them', () => {
  const pay = (id: string, day: string, amount: number, cancelled = false) =>
    ({
      id,
      paidOn: day,
      recordedAt: `${day}T06:00:00Z`,
      amount,
      cancelled,
      stage: 'success',
    }) as PlatformPayment;
  const ask = (id: string, profileId: string, name: string, amount: number, request: string) => ({
    ...{ id, profileId, name, amount, request, stage: 'success', askedAt: '2026-11-01T06:00:00Z' },
  });
  const client = (id: string, fee: number | null, open = true) => ({
    ...{ id, memberCode: id, name: `Client ${id}`, phone: null, email: null },
    ...{ origin: 'online' as const, leadReference: null, leadSource: null },
    ...{ agent: null, fee, paid: 0, open },
  });
  const rows: FeeRows = {
    clients: [client('a', 50), client('b', 40), client('left', 30, false), client('c', null)],
    asks: [
      ask('a1', 'a', 'Registration fee', 20, 'confirmed'),
      ask('a2', 'a', 'Second part', 10, 'claimed'),
      ask('a3', 'a', 'Third part', 20, 'open'),
    ],
    links: new Map([
      ['p1', { profileId: 'a', askId: 'a1' }],
      ['p2', { profileId: 'a', askId: 'a1' }],
      ['p3', { profileId: 'c', askId: null }],
    ]),
    payments: [
      pay('p3', '2026-12-05', 7),
      pay('p2', '2026-12-02', 20),
      pay('p1', '2026-12-01', 20, true),
    ],
  };
  const all = clientFees(rows, 'all');
  assert.deepEqual(
    all.map((row) => row.memberCode),
    ['c', 'a', 'b'],
  );
  assert.deepEqual(
    all[1]!.parts.map((part) => [part.name, part.amount, part.state, part.payment?.id ?? null]),
    [
      ['Registration fee', 20, 'paid', 'p2'],
      ['Second part', 10, 'checking', null],
      ['Third part', 20, 'unpaid', null],
      ['Registration fee', 20, 'cancelled', 'p1'],
    ],
  );
  assert.deepEqual(
    all[0]!.parts.map((part) => [part.name, part.state]),
    [[null, 'paid']],
  );
  assert.equal(clientFees(rows, '2026-12').length, 2);
  assert.equal(clientFees(rows, '2026-11').length, 0);
});

await test('without PLATFORM_HOST there is no panel, and it cannot be an agency address', async () => {
  const { app } = await appWith('admin', '');
  const response = await app.inject({
    url: '/api/v1/platform/overview',
    headers: { host: 'console.test' },
  });
  assert.equal(response.statusCode, 404);
  await app.close();
  assert.throws(() => loadConfig({ ...env, PLATFORM_HOST: 'localhost' }), /PLATFORM_HOST/);
});
