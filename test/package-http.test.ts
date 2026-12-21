import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import type { ClientPackageView, MembershipPackage } from '../src/bo/membership-package.js';
import { buildApp } from '../src/controller/app.js';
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

const PACKAGE = '55555555-5555-4555-8555-555555555555';
const PROFILE = '66666666-6666-4666-8666-666666666666';
const item: MembershipPackage = {
  id: PACKAGE,
  position: 1,
  look: 'basic',
  name: { bn: 'বেসিক', en: 'Basic' },
  badge: { bn: 'শুরু', en: 'Start' },
  summary: { bn: '', en: 'A start.' },
  features: [{ bn: '', en: 'Registration' }],
  includesPrevious: false,
  durationMonths: 6,
  visible: true,
};
const view: ClientPackageView = { current: null, history: [], options: [] };
const INPUT = {
  look: 'basic',
  name: { en: 'Basic' },
  badge: { en: 'Start' },
  summary: { en: 'A start.' },
  features: [{ en: 'Registration' }],
  includesPrevious: false,
  durationMonths: 6,
  visible: true,
};

async function setup(role: 'admin' | 'agent' | 'member' = 'admin') {
  const calls: { name: string; args: unknown[] }[] = [];
  const record =
    <T>(name: string, value: T) =>
    async (...args: unknown[]) => {
      calls.push({ name, args });
      return value;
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
    packages: {
      publicList: record('publicList', [item]),
      adminList: record('adminList', [item]),
      create: record('create', [item]),
      update: record('update', [item]),
      remove: record('remove', [item]),
      reorder: record('reorder', [item]),
      clientView: record('clientView', view),
      assign: record('assign', view),
      end: record('end', view),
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
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { host: 'localhost', authorization: 'Bearer valid.jwt.token' },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return { app, call, calls };
}

await test('the public list needs no sign-in and is read for the host agency', async (t) => {
  const { app, calls } = await setup();
  t.after(() => app.close());
  const res = await app.inject({ url: '/api/v1/public/packages', headers: { host: 'localhost' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { packages: [item] });
  assert.deepEqual(calls, [{ name: 'publicList', args: [agency] }]);
});

await test('only an admin keeps the list; an agent and a member are refused before the service', async (t) => {
  for (const role of ['agent', 'member'] as const) {
    const { app, call, calls } = await setup(role);
    t.after(() => app.close());
    assert.equal((await call('GET', '/api/v1/admin/packages')).statusCode, 403, role);
    assert.equal((await call('POST', '/api/v1/admin/packages', INPUT)).statusCode, 403, role);
    assert.equal((await call('DELETE', `/api/v1/admin/packages/${PACKAGE}`)).statusCode, 403, role);
    assert.equal(calls.length, 0);
  }
  const { app, call, calls } = await setup();
  t.after(() => app.close());
  assert.equal((await call('POST', '/api/v1/admin/packages', INPUT)).statusCode, 201);
  assert.equal(
    (await call('PUT', '/api/v1/admin/packages/order', { ids: [PACKAGE] })).statusCode,
    200,
  );
  assert.equal(calls.at(-1)!.name, 'reorder');
  for (const bad of [
    {},
    { ...INPUT, name: { en: '' } },
    { ...INPUT, durationMonths: 0 },
    { ...INPUT, look: 'gold' },
    { ...INPUT, features: Array.from({ length: 13 }, () => ({ en: 'x' })) },
  ])
    assert.equal(
      (await call('PUT', `/api/v1/admin/packages/${PACKAGE}`, bad)).statusCode,
      400,
      JSON.stringify(bad),
    );
  assert.equal((await call('PUT', '/api/v1/admin/packages/not-an-id', INPUT)).statusCode, 400);
});

await test("staff give a client's package; a member reads only their own", async (t) => {
  const staff = await setup('agent');
  t.after(() => staff.app.close());
  const url = `/api/v1/staff/clients/${PROFILE}/package`;
  assert.equal((await staff.call('PUT', url, { packageId: PACKAGE })).statusCode, 200);
  assert.equal(staff.calls[0]!.name, 'assign');
  assert.equal(staff.calls[0]!.args[1], PROFILE);
  assert.equal(staff.calls[0]!.args[2], PACKAGE);
  assert.equal((await staff.call('PUT', url, { packageId: 'x' })).statusCode, 400);
  assert.equal((await staff.call('DELETE', url)).statusCode, 200);
  assert.equal((await staff.call('GET', '/api/v1/me/package')).statusCode, 403);

  const member = await setup('member');
  t.after(() => member.app.close());
  assert.equal((await member.call('GET', url)).statusCode, 403);
  const own = await member.call('GET', '/api/v1/me/package');
  assert.equal(own.statusCode, 200);
  assert.deepEqual(own.json(), view);
  assert.deepEqual(member.calls[0]!.args[1], { kind: 'own' });
});
