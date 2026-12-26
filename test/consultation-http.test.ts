import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pino } from 'pino';
import type { Redis } from 'ioredis';
import type { CodeOutcome, ConsultationResult } from '../src/bo/consultation.js';
import { loadConfig } from '../src/config/env.js';
import { buildApp } from '../src/controller/app.js';
import {
  account,
  agency,
  authFor,
  env,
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

// Talk to us, reworked (owner, 19 December 2026): the form answers 202 with a code sent, or 201 with the enquiry saved
// and the agency's two numbers; the numbers never appear before that; the unverified request needs the person check.

const redis = {
  defineCommand: () => {},
  rateLimit: (...args: unknown[]) => {
    (args.at(-1) as (err: null, value: number[]) => void)(null, [1, 60000]);
  },
} as unknown as Redis;

const origin = 'http://localhost';
const saved: ConsultationResult = {
  reference: '7KQ3-9XAB',
  adviserPhone: '+8809612345678',
  whatsappPhone: '+8801711111111',
  ticket: 't'.repeat(43),
  verified: false,
  returning: false,
  callbackRequested: true,
  visitRequested: false,
};
const form = {
  name: 'Rahima',
  phone: '01712345678',
  email: 'rahima@example.com',
  heardFrom: 'facebook',
  intent: 'call',
  locale: 'bn',
};

async function setup(outcome: CodeOutcome) {
  const calls: { name: string; args: unknown[] }[] = [];
  // Cloudflare's answer: only the token "good" passes. Read when the app builds its verifier.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: URLSearchParams }) =>
    new Response(
      JSON.stringify({ success: init.body.get('response') === 'good' }),
    )) as unknown as typeof fetch;
  const app = await buildApp({
    config: loadConfig({ ...env, TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' }),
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
    consultations: {
      requestUnverified: async (...args: unknown[]) => {
        calls.push({ name: 'requestUnverified', args });
        return saved;
      },
      act: async (...args: unknown[]) => void calls.push({ name: 'act', args }),
    } as never,
    consultationProcess: {
      sendCode: async (...args) => {
        calls.push({ name: 'sendCode', args });
        return outcome;
      },
      submit: async () => ({ ...saved, verified: true }),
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
    auth: authFor(async () => account),
    access: unusedAccess,
  });
  globalThis.fetch = realFetch;
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { host: 'localhost', origin, 'x-turnstile-token': 'good', ...headers },
      payload,
    });
  return { app, post, calls };
}

await test('with codes off the form answers 201 with the enquiry and the numbers, uncached; no office is needed', async (t) => {
  const { app, post, calls } = await setup({ status: 'saved', ...saved });
  t.after(() => app.close());
  const res = await post('/api/v1/public/consultations/code', form);
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), { status: 'saved', ...saved });
  const input = calls[0]!.args[1] as { office?: number; heardFrom?: string; email?: string };
  assert.equal(input.office, undefined, 'the form carries no office');
  assert.equal(input.heardFrom, 'facebook', 'where they heard of us is kept');
  assert.equal(input.email, 'rahima@example.com');
  // A branch page may still attach its office.
  await post('/api/v1/public/consultations/code', { ...form, office: 1 });
  assert.equal((calls[1]!.args[1] as { office?: number }).office, 1);
});

await test('with codes on the form answers 202 with no number at all', async (t) => {
  const { app, post } = await setup({ status: 'code_sent', resendAfter: 60, expiresIn: 300 });
  t.after(() => app.close());
  const res = await post('/api/v1/public/consultations/code', form);
  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.json(), { status: 'code_sent', resendAfter: 60, expiresIn: 300 });
  assert.doesNotMatch(res.body, /9612345678|1711111111/);
});

await test('the form and the unverified request need the person check and the own origin', async (t) => {
  const { app, post, calls } = await setup({ status: 'saved', ...saved });
  t.after(() => app.close());
  for (const url of [
    '/api/v1/public/consultations/code',
    '/api/v1/public/consultations/unverified',
  ]) {
    const details = { ...form, locale: undefined };
    const body = url.endsWith('/code') ? form : details;
    const noCheck = await post(url, body, { 'x-turnstile-token': 'bad' });
    assert.equal(noCheck.statusCode, 400, url);
    assert.equal(noCheck.json().error.code, 'CAPTCHA_FAILED', url);
    assert.doesNotMatch(noCheck.body, /9612345678/);
    const elsewhere = await post(url, body, { origin: 'https://evil.example' });
    assert.equal(elsewhere.statusCode, 403, url);
  }
  assert.equal(calls.length, 0, 'nothing reaches the service');
});

await test('the unverified request answers 201 with the enquiry and the numbers', async (t) => {
  const { app, post, calls } = await setup({ status: 'saved', ...saved });
  t.after(() => app.close());
  const details = { ...form, locale: undefined };
  const res = await post('/api/v1/public/consultations/unverified', details);
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), saved);
  assert.equal(calls[0]!.name, 'requestUnverified');
  // The office question is gone; an office is still accepted from a branch page.
  assert.equal(
    (await post('/api/v1/public/consultations/unverified', { ...details, office: 0 })).statusCode,
    201,
  );
});

await test('the option picked is a next step: adviser, call or whatsapp; anything else is refused', async (t) => {
  const { app, post, calls } = await setup({ status: 'saved', ...saved });
  t.after(() => app.close());
  for (const action of ['adviser', 'call', 'whatsapp']) {
    const res = await post('/api/v1/public/consultations/7KQ3-9XAB/actions', {
      ticket: saved.ticket,
      action,
    });
    assert.equal(res.statusCode, 204, action);
  }
  assert.deepEqual(
    calls.map((c) => (c.args[2] as { action: string }).action),
    ['adviser', 'call', 'whatsapp'],
  );
  const bad = await post('/api/v1/public/consultations/7KQ3-9XAB/actions', {
    ticket: saved.ticket,
    action: 'office',
  });
  assert.equal(bad.statusCode, 400);
});

await test('300 people on one address (a wedding fair on one Wi-Fi) may send the form in ten minutes', async (t) => {
  const { app, post } = await setup({ status: 'saved', ...saved });
  t.after(() => app.close());
  const code = await post('/api/v1/public/consultations/code', form);
  assert.equal(code.headers['x-ratelimit-limit'], '300');
  const unverified = await post('/api/v1/public/consultations/unverified', {
    ...form,
    locale: undefined,
  });
  assert.equal(unverified.headers['x-ratelimit-limit'], '300');
  // Every page asks which ways of signing in are on.
  const methods = await app.inject({ url: '/api/v1/auth/methods', headers: { host: 'localhost' } });
  assert.equal(methods.headers['x-ratelimit-limit'], '1200');
});
