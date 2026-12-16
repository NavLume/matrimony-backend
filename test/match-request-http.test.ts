import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import { buildApp } from '../src/controller/app.js';
import type { ProfileActor } from '../src/service/profile-service.js';
import {
  account,
  agency,
  authFor,
  config,
  unusedAccess,
  unusedCandidates,
  unusedConnections,
  unusedClients,
  unusedInvitations,
  unusedPhotos,
  unusedCvs,
  unusedLive,
  unusedMatches,
  unusedProfiles,
  unusedReviews,
} from './fixtures.js';

const redis = {
  defineCommand: () => {},
  rateLimit: (...args: unknown[]) => {
    (args.at(-1) as (err: null, value: number[]) => void)(null, [1, 60000]);
  },
} as unknown as Redis;

const CONNECTION = '11111111-1111-4111-8111-111111111111';
const PROFILE = '22222222-2222-4222-8222-222222222222';
const base = `/api/v1/staff/connections/${CONNECTION}/match-request`;

async function setup(role: 'admin' | 'agent' | 'member' = 'agent') {
  const calls: { name: string; actor: ProfileActor; args: unknown[] }[] = [];
  const record =
    (name: string) =>
    async (actor: ProfileActor, ...args: unknown[]) => {
      calls.push({ name, actor, args });
      return { connectionId: CONNECTION } as never;
    };
  const app = await buildApp({
    config,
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
    connections: unusedConnections,
    invitations: unusedInvitations,
    matches: unusedMatches,
    matchRequests: {
      view: record('view'),
      start: record('start'),
      update: record('update'),
      cancel: record('cancel'),
      askLater: record('askLater'),
      withdrawLater: record('withdrawLater'),
      decideLater: record('decideLater'),
    },
    registrations: { signInMethods: async () => null },
    identities: {
      tenant: async () => ({
        id: agency,
        hostname: 'localhost',
        name: 'MSBD',
        locale: 'bn',
        publicConfig: { branches: [], successStories: [] },
      }),
    },
    auth: authFor(async () => ({ ...account, role })),
    access: unusedAccess,
  });
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { host: 'localhost', authorization: 'Bearer valid.jwt.token' },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return { app, call, calls };
}

await test('a member is refused every match-request route; nothing reaches the service', async (t) => {
  const { app, call, calls } = await setup('member');
  t.after(() => app.close());
  assert.equal((await call('GET', base)).statusCode, 403);
  assert.equal((await call('POST', base, {})).statusCode, 403);
  assert.equal((await call('POST', `${base}/cancel`)).statusCode, 403);
  assert.equal(
    (await call('POST', `${base}/sides/${PROFILE}/later`, { dueOn: '2027-01-01', note: 'Later' }))
      .statusCode,
    403,
  );
  assert.equal(calls.length, 0);
});

await test('only an admin decides a later; an agent is refused', async (t) => {
  const { app, call, calls } = await setup('agent');
  t.after(() => app.close());
  const res = await call('POST', `${base}/sides/${PROFILE}/later/decide`, { approve: true });
  assert.equal(res.statusCode, 403);
  assert.equal(calls.length, 0);
});

await test('bodies and ids are checked; ?for= is passed on; start answers 201', async (t) => {
  const { app, call, calls } = await setup('agent');
  t.after(() => app.close());
  assert.equal((await call('GET', '/api/v1/staff/connections/nope/match-request')).statusCode, 400);
  assert.equal((await call('GET', `${base}?for=nope`)).statusCode, 400);
  assert.equal((await call('POST', base, { fees: [] })).statusCode, 400);
  assert.equal(
    (await call('POST', `${base}/sides/${PROFILE}/later`, { dueOn: '2027-01-01', note: 'ok' }))
      .statusCode,
    400,
  );
  assert.equal(calls.length, 0);

  assert.equal((await call('GET', `${base}?for=${PROFILE}`)).statusCode, 200);
  assert.equal(calls[0]?.args[1], PROFILE);
  const started = await call('POST', base, { note: ' Families agreed ' });
  assert.equal(started.statusCode, 201);
  assert.deepEqual(calls[1]?.args[1], { note: 'Families agreed' });
  const later = await call('POST', `${base}/sides/${PROFILE}/later`, {
    dueOn: '2027-01-01',
    note: 'After the wedding',
  });
  assert.equal(later.statusCode, 200);
  assert.deepEqual(calls[2]?.args.slice(0, 3), [
    CONNECTION,
    PROFILE,
    { dueOn: '2027-01-01', note: 'After the wedding' },
  ]);
});

await test('an admin must give a reason to decline', async (t) => {
  const { app, call, calls } = await setup('admin');
  t.after(() => app.close());
  const res = await call('POST', `${base}/sides/${PROFILE}/later/decide`, { approve: false });
  assert.equal(res.statusCode, 400);
  const ok = await call('POST', `${base}/sides/${PROFILE}/later/decide`, {
    approve: false,
    reason: 'Collect it first',
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(calls.length, 1);
});
