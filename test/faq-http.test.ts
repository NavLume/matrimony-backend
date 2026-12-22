import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import type { FaqTopic } from '../src/bo/faq.js';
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

const TOPIC = '55555555-5555-4555-8555-555555555555';
const ITEM = '66666666-6666-4666-8666-666666666666';
const topics: FaqTopic[] = [
  {
    id: TOPIC,
    icon: 'building',
    title: { bn: 'আমাদের সম্পর্কে', en: 'About us' },
    items: [
      {
        id: ITEM,
        question: { bn: 'প্রশ্ন', en: 'Q' },
        answer: { bn: 'উত্তর', en: 'A' },
        visible: true,
      },
    ],
  },
];
const TOPIC_INPUT = { icon: 'route', title: { bn: 'সেবা' } };
const ITEM_INPUT = {
  topicId: TOPIC,
  question: { bn: 'প্রশ্ন' },
  answer: { bn: 'উত্তর' },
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
    faq: {
      publicList: record('publicList', topics),
      adminList: record('adminList', topics),
      createTopic: record('createTopic', topics),
      updateTopic: record('updateTopic', topics),
      removeTopic: record('removeTopic', topics),
      reorderTopics: record('reorderTopics', topics),
      createItem: record('createItem', topics),
      updateItem: record('updateItem', topics),
      removeItem: record('removeItem', topics),
      reorderItems: record('reorderItems', topics),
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

await test('the public FAQ needs no sign-in and is read for the host agency', async (t) => {
  const { app, calls } = await setup();
  t.after(() => app.close());
  const res = await app.inject({ url: '/api/v1/public/faq', headers: { host: 'localhost' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { topics });
  assert.deepEqual(calls, [{ name: 'publicList', args: [agency] }]);
});

await test('only an admin keeps the FAQ; an agent and a member are refused before the service', async (t) => {
  for (const role of ['agent', 'member'] as const) {
    const { app, call, calls } = await setup(role);
    t.after(() => app.close());
    assert.equal((await call('GET', '/api/v1/admin/faq')).statusCode, 403, role);
    assert.equal((await call('POST', '/api/v1/admin/faq/items', ITEM_INPUT)).statusCode, 403, role);
    assert.equal((await call('DELETE', `/api/v1/admin/faq/topics/${TOPIC}`)).statusCode, 403, role);
    assert.equal(calls.length, 0);
  }
});

await test('the admin routes reach the right service call with checked input', async (t) => {
  const { app, call, calls } = await setup();
  t.after(() => app.close());
  assert.equal((await call('GET', '/api/v1/admin/faq')).statusCode, 200);
  assert.equal((await call('POST', '/api/v1/admin/faq/topics', TOPIC_INPUT)).statusCode, 201);
  assert.equal(
    (await call('PUT', '/api/v1/admin/faq/topics/order', { ids: [TOPIC] })).statusCode,
    200,
  );
  assert.equal(calls.at(-1)!.name, 'reorderTopics');
  assert.equal(
    (await call('PUT', `/api/v1/admin/faq/topics/${TOPIC}`, TOPIC_INPUT)).statusCode,
    200,
  );
  assert.equal(
    (await call('PUT', `/api/v1/admin/faq/topics/${TOPIC}/order`, { ids: [ITEM] })).statusCode,
    200,
  );
  assert.equal(calls.at(-1)!.name, 'reorderItems');
  assert.equal(calls.at(-1)!.args[1], TOPIC);
  assert.equal((await call('POST', '/api/v1/admin/faq/items', ITEM_INPUT)).statusCode, 201);
  assert.equal((await call('PUT', `/api/v1/admin/faq/items/${ITEM}`, ITEM_INPUT)).statusCode, 200);
  assert.equal((await call('DELETE', `/api/v1/admin/faq/items/${ITEM}`)).statusCode, 200);
  assert.equal(calls.at(-1)!.name, 'removeItem');
  assert.equal((await call('DELETE', `/api/v1/admin/faq/topics/${TOPIC}`)).statusCode, 200);

  for (const bad of [
    {},
    { ...ITEM_INPUT, topicId: 'x' },
    { ...ITEM_INPUT, question: { bn: '' } },
    { ...ITEM_INPUT, answer: { en: 'Only English' } },
    { ...ITEM_INPUT, extra: true },
  ])
    assert.equal(
      (await call('PUT', `/api/v1/admin/faq/items/${ITEM}`, bad)).statusCode,
      400,
      JSON.stringify(bad),
    );
  assert.equal(
    (await call('PUT', '/api/v1/admin/faq/items/not-an-id', ITEM_INPUT)).statusCode,
    400,
  );
  assert.equal(
    (await call('POST', '/api/v1/admin/faq/topics', { icon: 'gold', title: { bn: 'x' } }))
      .statusCode,
    400,
  );
});
