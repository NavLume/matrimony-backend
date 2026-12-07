import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import type { MemberTrial, StaffTrial } from '../src/bo/trial.js';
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

const CLIENT = '33333333-3333-4333-8333-333333333333';
const CANDIDATE = '44444444-4444-4444-8444-444444444444';
const memberTrial: MemberTrial = {
  enabled: true,
  open: true,
  cards: [
    {
      slot: 1,
      ageBand: { min: 25, max: 29 },
      professionCode: null,
      districtCode: 'dhaka',
      religionCode: null,
      countryCode: 'bangladesh',
      educationCode: 'bachelors',
      wants: {
        ageMin: null,
        ageMax: null,
        educationMinCode: null,
        professionCodes: [],
        districtCodes: [],
        practiceCodes: [],
      },
      photo: 'clear',
      verified: true,
    },
  ],
  locked: [],
  more: { count: 12, few: false },
};
const staffTrial: StaffTrial = { enabled: true, open: true, picks: [], suggestions: [] };

async function setup(role: 'admin' | 'agent' | 'member' | 'guardian') {
  const calls: { name: string; actor: ProfileActor; args: unknown[] }[] = [];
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
    trials: {
      member: async (actor) => {
        calls.push({ name: 'member', actor, args: [] });
        return memberTrial;
      },
      photo: async (actor, ...args) => {
        calls.push({ name: 'photo', actor, args });
        return Buffer.from('webp');
      },
      staff: async (actor, ...args) => {
        calls.push({ name: 'staff', actor, args });
        return staffTrial;
      },
      setPick: async (actor, ...args) => {
        calls.push({ name: 'setPick', actor, args });
        return staffTrial;
      },
      open: async (actor, ...args) => {
        calls.push({ name: 'open', actor, args });
        return { candidateId: '33333333-3333-4333-8333-333333333333' };
      },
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
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { host: 'localhost', authorization: 'Bearer valid.jwt.token' },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return { app, call, calls };
}

await test('a member reads their trial uncached and a card photo privately; staff and guardians are refused', async (t) => {
  const { app, call, calls } = await setup('member');
  t.after(() => app.close());
  const trial = await call('GET', '/api/v1/me/trial');
  assert.equal(trial.statusCode, 200);
  assert.equal(trial.headers['cache-control'], 'no-store');
  assert.deepEqual(trial.json(), memberTrial);
  const photo = await call('GET', '/api/v1/me/trial/2/photo?size=full');
  assert.equal(photo.statusCode, 200);
  assert.equal(photo.headers['content-type'], 'image/webp');
  assert.equal(photo.headers['cache-control'], 'private, max-age=60');
  assert.deepEqual(calls.at(-1)?.args, [2, 'full']);
  assert.equal((await call('GET', '/api/v1/me/trial/4/photo')).statusCode, 400);
  const opened = await call('POST', '/api/v1/me/trial/3/open');
  assert.equal(opened.statusCode, 200);
  assert.deepEqual(opened.json(), { candidateId: '33333333-3333-4333-8333-333333333333' });
  assert.deepEqual(calls.at(-1)?.args.slice(0, 1), [3]);
  assert.equal((await call('POST', '/api/v1/me/trial/0/open')).statusCode, 400);
  assert.equal(
    (await call('PUT', `/api/v1/staff/clients/${CLIENT}/trial/1`, { candidateId: CANDIDATE }))
      .statusCode,
    403,
  );
  for (const role of ['admin', 'agent', 'guardian'] as const) {
    const other = await setup(role);
    t.after(() => other.app.close());
    assert.equal((await other.call('GET', '/api/v1/me/trial')).statusCode, 403, role);
    assert.equal((await other.call('GET', '/api/v1/me/trial/1/photo')).statusCode, 403, role);
    assert.equal((await other.call('POST', '/api/v1/me/trial/1/open')).statusCode, 403, role);
  }
  const anonymous = await app.inject({ url: '/api/v1/me/trial', headers: { host: 'localhost' } });
  assert.equal(anonymous.statusCode, 401);
});

await test('staff read a client trial and put someone on a card by id or member code', async (t) => {
  const { app, call, calls } = await setup('agent');
  t.after(() => app.close());
  assert.equal((await call('GET', `/api/v1/staff/clients/${CLIENT}/trial`)).statusCode, 200);
  const byId = await call('PUT', `/api/v1/staff/clients/${CLIENT}/trial/3`, {
    candidateId: CANDIDATE,
  });
  assert.equal(byId.statusCode, 200);
  assert.deepEqual(calls.at(-1)?.args.slice(0, 3), [CLIENT, 3, { candidateId: CANDIDATE }]);
  await call('PUT', `/api/v1/staff/clients/${CLIENT}/trial/1`, { memberCode: 'm1234567' });
  assert.deepEqual(calls.at(-1)?.args[2], { memberCode: 'M1234567' });
  const before = calls.length;
  for (const [url, body] of [
    [`/api/v1/staff/clients/${CLIENT}/trial/0`, { candidateId: CANDIDATE }],
    [`/api/v1/staff/clients/not-a-uuid/trial/1`, { candidateId: CANDIDATE }],
    [`/api/v1/staff/clients/${CLIENT}/trial/1`, {}],
    [`/api/v1/staff/clients/${CLIENT}/trial/1`, { memberCode: 'M1', candidateId: CANDIDATE }],
  ] as const)
    assert.equal((await call('PUT', url, body)).statusCode, 400, url);
  assert.equal(calls.length, before, 'nothing invalid reaches the service');
  const member = await setup('member');
  t.after(() => member.app.close());
  assert.equal((await member.call('GET', `/api/v1/staff/clients/${CLIENT}/trial`)).statusCode, 403);
});
