import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSettings, settingsInputSchema } from '../src/bo/agency-settings.js';
import {
  cleanPath,
  consultationActionSchema,
  consultationCodeSchema,
  consultationInputSchema,
  leadFromRegistration,
  normaliseHost,
  referenceFrom,
  referrerHost,
  sourceOf,
  unverifiedInputSchema,
} from '../src/bo/consultation.js';
import type { WorkflowEvent } from '../src/bo/event.js';
import type { NewConsultation } from '../src/db/raw/repository/consultation-repository.js';
import type { ConsultationUnit } from '../src/db/service/consultation-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { ConsultationProcess } from '../src/process/consultation-process.js';
import { ConsultationService } from '../src/service/consultation-service.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const actor = (role: 'admin' | 'agent' | 'member', accountId: string) => ({
  agencyId: AGENCY,
  accountId,
  role,
});
const PHONE = '+8801712345678';

// ---- pure rules -----------------------------------------------------------------------------------

void test('the source is read from campaign tags first, then the referring site', () => {
  assert.equal(sourceOf({ utmSource: 'qr', utmCampaign: 'lalmatia' }, 'msbd.test'), 'qr');
  assert.equal(sourceOf({ utmMedium: 'QR-code' }, 'msbd.test'), 'qr');
  assert.equal(sourceOf({ utmSource: 'facebook', utmMedium: 'paid' }, null), 'facebook');
  assert.equal(sourceOf({ utmSource: 'fb' }, null), 'facebook');
  assert.equal(sourceOf({ utmSource: 'google', utmMedium: 'cpc' }, null), 'google');
  assert.equal(sourceOf({ referrer: 'https://www.google.com.bd/search?q=x' }, null), 'google');
  assert.equal(sourceOf({ referrer: 'https://m.facebook.com/' }, null), 'facebook');
  assert.equal(sourceOf({ referrer: 'https://l.messenger.com/' }, null), 'facebook');
  assert.equal(sourceOf({ referrer: 'https://news.example.org/a' }, null), 'other_site');
  // Moving between the agency's own pages is not a referral.
  assert.equal(sourceOf({ referrer: 'https://www.msbd.test/about' }, 'msbd.test'), 'direct');
  assert.equal(sourceOf(undefined, null), 'direct');
  assert.equal(sourceOf({ utmSource: 'newsletter' }, null), 'other_site');
});

void test('the old site, by its tag or its address, and ad click ids are recognised', () => {
  const old = ['marriagesolutionbd.com'];
  assert.equal(sourceOf({ utmSource: 'old_site' }, null), 'old_site');
  assert.equal(sourceOf({ utmSource: 'old-site', utmCampaign: 'header' }, null), 'old_site');
  assert.equal(
    sourceOf({ referrer: 'https://www.marriagesolutionbd.com/blog/x' }, null, old),
    'old_site',
  );
  assert.equal(
    sourceOf({ referrer: 'https://shop.marriagesolutionbd.com/' }, null, old),
    'old_site',
  );
  assert.equal(
    sourceOf({ referrer: 'https://notmarriagesolutionbd.com/' }, null, old),
    'other_site',
  );
  // A forgotten tag: the network's own click id still names it.
  assert.equal(sourceOf({ clickId: 'facebook' }, null), 'facebook');
  assert.equal(sourceOf({ clickId: 'google', referrer: 'https://example.org/' }, null), 'google');
  // A deliberate tag wins over the click id.
  assert.equal(sourceOf({ utmSource: 'qr', clickId: 'facebook' }, null), 'qr');
  assert.equal(
    normaliseHost(' https://WWW.MarriageSolutionBD.com/contact '),
    'marriagesolutionbd.com',
  );
  assert.equal(normaliseHost('localhost'), null);
  assert.equal(normaliseHost('not a domain'), null);
});

void test('the old site addresses are an optional admin setting, kept as bare hosts', () => {
  const base = {
    attention: { reviewDays: 2, unansweredDays: 5, noCandidatesDays: 3, noMeetingDays: 7 },
    messaging: { enabled: false, perMemberDaily: 3, dailyLimit: 100 },
    assignment: { mode: 'automatic' },
  };
  assert.equal(settingsInputSchema.parse(base).leads, undefined);
  assert.deepEqual(
    settingsInputSchema.parse({
      ...base,
      leads: { oldSiteHosts: ['https://www.msbd.com/', 'msbd.com', 'blog.msbd.com'] },
    }).leads,
    { oldSiteHosts: ['msbd.com', 'blog.msbd.com'] },
  );
  assert.throws(() => settingsInputSchema.parse({ ...base, leads: { oldSiteHosts: ['nope'] } }));
  assert.deepEqual(parseSettings({}).leads, {
    oldSiteHosts: [],
    followUpHours: 2,
    adviserPhone: null,
    whatsappPhone: null,
  });
  assert.deepEqual(parseSettings({ leads: { oldSiteHosts: ['msbd.com', 7, 'x'] } }).leads, {
    oldSiteHosts: ['msbd.com'],
    followUpHours: 2,
    adviserPhone: null,
    whatsappPhone: null,
  });
});

void test('the adviser and WhatsApp numbers are admin settings: a hotline or landline is fine, empty clears', () => {
  const base = {
    attention: { reviewDays: 2, unansweredDays: 5, noCandidatesDays: 3, noMeetingDays: 7 },
    messaging: { enabled: false, perMemberDaily: 3, dailyLimit: 100 },
    assignment: { mode: 'automatic' },
  };
  const leads = (value: object) => settingsInputSchema.parse({ ...base, leads: value }).leads;
  assert.deepEqual(leads({ adviserPhone: '09612-345678', whatsappPhone: '01712 345678' }), {
    adviserPhone: '+8809612345678',
    whatsappPhone: '+8801712345678',
  });
  assert.equal(leads({ adviserPhone: '02-5555555' })?.adviserPhone, '+88025555555');
  assert.equal(leads({ whatsappPhone: '+44 7700 900123' })?.whatsappPhone, '+447700900123');
  assert.equal(leads({ adviserPhone: '' })?.adviserPhone, null, 'an empty box clears it');
  assert.equal(leads({ adviserPhone: null })?.adviserPhone, null);
  assert.equal(leads({})?.adviserPhone, undefined, 'left out keeps what is stored');
  assert.throws(() => leads({ adviserPhone: 'call us' }));
  assert.throws(() => leads({ whatsappPhone: '12345' }));
  // Read leniently: a stored value that no longer reads as a number is no number.
  const stored = parseSettings({ leads: { adviserPhone: '+8809612345678', whatsappPhone: 42 } });
  assert.equal(stored.leads.adviserPhone, '+8809612345678');
  assert.equal(stored.leads.whatsappPhone, null);
});

void test('only the referrer host and the path without its query are kept', () => {
  assert.equal(referrerHost('https://www.Google.com/search?q=name+phone'), 'google.com');
  assert.equal(referrerHost('javascript:alert(1)'), null);
  assert.equal(referrerHost('not a url'), null);
  assert.equal(cleanPath('/bn/talk-to-us?utm_source=qr&phone=017'), '/bn/talk-to-us');
  assert.equal(cleanPath('https://evil.test/'), null);
});

void test('a reference has no characters that are easy to mishear', () => {
  const reference = referenceFrom(new Uint8Array([0, 1, 2, 3, 30, 31, 200, 255]));
  assert.match(reference, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  assert.doesNotMatch(reference, /[01IOL]/);
});

void test('a broken tracking value never stops the enquiry', () => {
  const parsed = consultationInputSchema.parse({
    name: 'Rahima',
    phone: '01712345678',
    code: '123456',
    origin: { utmSource: 'x'.repeat(500), firstSeenAt: 'yesterday', referrer: 42 },
  });
  assert.equal(parsed.phone, PHONE);
  assert.equal(parsed.origin?.utmSource, undefined);
  assert.equal(parsed.origin?.firstSeenAt, undefined);
  assert.throws(() => consultationInputSchema.parse({ name: 'R', phone: '017', code: '1' }));
});
// ---- the service, with an in-memory unit ----------------------------------------------------------

interface Row extends NewConsultation {
  id: string;
  visits: number;
  callback: boolean;
  verified: boolean;
  codeSent: number;
  called: boolean;
  visit: string | null;
  whatsappOpened: boolean;
  chosen: string | null;
  forWhom: string | null;
  status: string;
  client?: { profileId: string; method: 'auto' | 'staff' } | null;
  blocked?: boolean;
  registration?: Date;
  createdAt: Date;
  contacted: boolean;
  reminded: boolean;
  escalated: boolean;
  callLog: string[];
}

interface Client {
  id: string;
  code: string;
  agentId: string | null;
  phones: string[];
}

const NUMBERS = { adviserPhone: '+8809612345678', whatsappPhone: '+8801711111111' };

function setup(
  opts: {
    mode?: 'automatic' | 'manual';
    agents?: string[];
    now?: () => Date;
    /** The agency's lead settings beyond the old-site address (the two numbers by default). */
    leads?: object;
  } = {},
) {
  const state = {
    rows: [] as Row[],
    notes: [] as { to: string; template: string; reference: string }[],
    events: [] as WorkflowEvent[],
    active: new Set(opts.agents ?? [AGENT]),
    clients: [] as Client[],
    matchLinks: [] as { id: string; token: string; agentId: string | null; leadId?: string }[],
    lookups: [] as { reference: string | null; phone: string | null }[],
  };
  const row = (id: string) => state.rows.find((r) => r.id === id)!;
  const unit = {
    agency: async () => ({
      publicConfig: {
        contact: { phone: '+880 2 5555 5555' },
        branches: [
          { name: { en: 'Lalmatia', bn: 'লালমাটিয়া' }, address: { en: 'Road 1' } },
          { name: { en: 'Gulshan' }, phone: '+880 2 4444 4444' },
        ],
      },
      settings: {
        assignment: { mode: opts.mode ?? 'automatic' },
        leads: { oldSiteHosts: ['msbd-old.test'], ...(opts.leads ?? NUMBERS) },
      },
    }),
    profileOfRef: async () => null,
    openByPhone: async (_a: string, phone: string) => {
      const found = [...state.rows]
        .reverse()
        .find((r) => r.phone === phone && r.status !== 'closed');
      return found
        ? {
            id: found.id,
            reference: found.reference,
            agentId: found.agentId,
            callbackRequested: found.callback,
            visitRequested: found.visit !== null,
            verified: found.verified,
          }
        : null;
    },
    chooseAdviser: async () => [...state.active][0] ?? null,
    isActiveStaff: async (_a: string, id: string) => state.active.has(id),
    matchLink: async (_a: string, token: string) =>
      state.matchLinks.find((link) => link.token === token) ?? null,
    joinMatchLink: async (_a: string, linkId: string, leadId: string) => {
      state.matchLinks.find((link) => link.id === linkId)!.leadId ??= leadId;
    },
    insert: async (_a: string, lead: NewConsultation) => {
      if (state.rows.some((r) => r.reference === lead.reference)) return null;
      const id = `lead-${state.rows.length + 1}`;
      state.rows.push({
        ...lead,
        id,
        // 11:00 in Bangladesh.
        createdAt: new Date('2026-11-21T05:00:00Z'),
        contacted: false,
        reminded: false,
        escalated: false,
        callLog: [],
        visits: 1,
        // As the INSERT does: a proved number is verified, a call request asks for a call, a code alone neither.
        callback: lead.mode === 'callback',
        verified: lead.mode === 'verified',
        codeSent: lead.mode === 'code' ? 1 : 0,
        called: false,
        visit: null,
        whatsappOpened: false,
        chosen: null,
        forWhom: null,
        status: 'new',
      });
      return id;
    },
    revisit: async (_a: string, id: string, ticketHash: string, agentId: string | null) => {
      if (row(id).verified) row(id).visits++;
      row(id).verified = true;
      row(id).ticketHash = ticketHash;
      if (agentId) row(id).agentId = agentId;
    },
    requestAgain: async (_a: string, id: string) => {
      if (row(id).verified || row(id).callback) row(id).visits++;
      row(id).callback = true;
    },
    markCodeSent: async (_a: string, id: string) => void row(id).codeSent++,
    setUnverifiedTicket: async (_a: string, id: string, ticketHash: string) => {
      if (!row(id).verified) row(id).ticketHash = ticketHash;
    },
    setChosenOption: async (_a: string, id: string, option: string) =>
      void (row(id).chosen = option),
    markRegistration: async (_a: string, id: string) =>
      void (row(id).registration ??= new Date('2026-11-28T05:00:00Z')),
    setEmail: async (_a: string, id: string, email: string) => void (row(id).email = email),
    addCall: async (_a: string, id: string, call: { outcome: string }) => {
      row(id).callLog.push(call.outcome);
      row(id).contacted = true;
      if (row(id).status === 'new' && call.outcome !== 'no_answer') row(id).status = 'contacted';
    },
    waitingForCall: async () =>
      state.rows
        .filter((r) => r.status === 'new' && !r.contacted && (!r.reminded || !r.escalated))
        .map((r) => ({
          id: r.id,
          reference: r.reference,
          agentId: r.agentId,
          createdAt: r.createdAt,
          reminded: r.reminded,
          escalated: r.escalated,
        })),
    markReminded: async (_a: string, id: string) => void (row(id).reminded = true),
    markEscalated: async (_a: string, id: string) => {
      row(id).reminded = true;
      row(id).escalated = true;
    },
    byTicket: async (_a: string, reference: string, ticketHash: string) => {
      const found = state.rows.find(
        (r) => r.reference === reference && r.ticketHash === ticketHash,
      );
      return found
        ? {
            id: found.id,
            agentId: found.agentId,
            callbackRequested: found.callback,
            called: found.called,
            visitRequested: found.visit !== null,
            chosenOption: found.chosen,
          }
        : null;
    },
    markCallback: async (_a: string, id: string) => void (row(id).callback = true),
    markCalled: async (_a: string, id: string) => void (row(id).called = true),
    markVisit: async (_a: string, id: string, time: string) => void (row(id).visit = time),
    markWhatsapp: async (_a: string, id: string) => void (row(id).whatsappOpened = true),
    setForWhom: async (_a: string, id: string, forWhom: string) => void (row(id).forWhom = forWhom),
    adminIds: async () => [ADMIN],
    notify: async (_a: string, to: string, template: string, reference: string) =>
      void state.notes.push({ to, template, reference }),
    one: async (_a: string, id: string) => {
      const found = state.rows.find((r) => r.id === id);
      return found
        ? ({
            id: found.id,
            reference: found.reference,
            adviser: found.agentId ? { id: found.agentId, name: '' } : null,
            client: found.client,
            status: found.status,
            createdAt: found.createdAt.toISOString(),
            firstContactAt: found.contacted ? '2026-11-21T06:00:00.000Z' : null,
          } as never)
        : null;
    },
    list: async (_a: string, filter: { agentId: string | null }) =>
      state.rows.filter((r) => !filter.agentId || r.agentId === filter.agentId) as never,
    setStatus: async (_a: string, id: string, change: { status: string }) =>
      void (row(id).status = change.status),
    assign: async (_a: string, id: string, agentId: string) => void (row(id).agentId = agentId),
    isActiveAgent: async (_a: string, id: string) => state.active.has(id),
    appendEvent: async (event: WorkflowEvent) => void state.events.push(event),
    // Clients and their numbers, for linking enquiries to the client they became.
    linkPending: async () => {
      const linked: { id: string; profileId: string }[] = [];
      for (const lead of state.rows) {
        if (lead.client || lead.blocked) continue;
        const owners = state.clients.filter((c) => c.phones.includes(lead.phone));
        if (owners.length !== 1) continue;
        lead.client = { profileId: owners[0]!.id, method: 'auto' };
        linked.push({ id: lead.id, profileId: owners[0]!.id });
      }
      return linked;
    },
    profileByCode: async (_a: string, code: string) => {
      const found = state.clients.find((c) => c.code === code);
      return found ? { id: found.id, agentId: found.agentId } : null;
    },
    clientAgent: async (_a: string, profileId: string) => {
      const found = state.clients.find((c) => c.id === profileId);
      return found ? { agentId: found.agentId } : null;
    },
    linkClient: async (_a: string, id: string, profileId: string) =>
      void (row(id).client = { profileId, method: 'staff' }),
    unlinkClient: async (_a: string, id: string) => {
      row(id).client = null;
      row(id).blocked = true;
    },
    lookup: async (_a: string, reference: string | null, phone: string | null) => {
      state.lookups.push({ reference, phone });
      return [];
    },
    ofClient: async (_a: string, profileId: string) =>
      state.rows.filter((r) => r.client?.profileId === profileId) as never,
  } as unknown as ConsultationUnit;
  let n = 0;
  const service = new ConsultationService(
    { inTransaction: async (_a, work) => work(unit) },
    opts.now ?? (() => new Date('2026-11-21T10:00:00Z')),
    () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    (size) => new Uint8Array(size).map((_, i) => (i * 7 + n++) % 256),
  );
  return { state, service };
}

const input = {
  name: 'Rahima',
  phone: PHONE,
  intent: 'call' as const,
  country: 'BD',
  origin: { utmSource: 'qr', utmCampaign: 'lalmatia' },
};

void test('a new enquiry is saved with its origin before the numbers are shown, and its agent is told', async () => {
  const { state, service } = setup();
  const result = await service.start(AGENCY, { ...input, office: 1 }, 'msbd.test');
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]!.source, 'qr');
  assert.equal(state.rows[0]!.utmCampaign, 'lalmatia');
  assert.equal(state.rows[0]!.office, 'Gulshan');
  assert.equal(state.rows[0]!.intent, 'call');
  assert.equal(state.rows[0]!.agentId, AGENT);
  assert.notEqual(state.rows[0]!.ticketHash, result.ticket, 'only a hash of the ticket is stored');
  assert.equal(
    result.adviserPhone,
    NUMBERS.adviserPhone,
    'the default adviser number, not the branch line',
  );
  assert.equal(result.whatsappPhone, NUMBERS.whatsappPhone);
  assert.equal(result.verified, true);
  assert.equal('adviser' in result, false, 'no staff member is named to the visitor');
  assert.equal(result.returning, false);
  assert.deepEqual(state.notes, [{ to: AGENT, template: 'lead.new', reference: result.reference }]);
  assert.equal(state.events[0]!.type, 'lead.created');
});

void test('the numbers come only from the settings: the public contact and branch numbers are never given', async () => {
  const { service } = setup({ leads: {} });
  const result = await service.start(AGENCY, { ...input, office: 1 }, null);
  assert.equal(
    result.adviserPhone,
    null,
    'not set: no number (the site says an adviser will call)',
  );
  assert.equal(result.whatsappPhone, null);
  assert.doesNotMatch(JSON.stringify(result), /5555|4444/);
  const unverified = await service.requestUnverified(
    AGENCY,
    { ...input, phone: '+8801812345678' },
    null,
  );
  assert.equal(unverified.adviserPhone, null);
  assert.equal(unverified.whatsappPhone, null);
});

void test('the same number again continues the same enquiry and keeps where it first came from', async () => {
  const { state, service } = setup();
  const first = await service.start(AGENCY, input, null);
  const again = await service.start(
    AGENCY,
    { ...input, intent: 'whatsapp', origin: { utmSource: 'facebook' } },
    null,
  );
  assert.equal(state.rows.length, 1);
  assert.equal(again.reference, first.reference);
  assert.equal(again.returning, true);
  assert.equal(state.rows[0]!.source, 'qr');
  assert.equal(state.rows[0]!.intent, 'call');
  assert.equal(state.rows[0]!.visits, 2);
  assert.notEqual(again.ticket, first.ticket);
  assert.equal(state.notes.length, 1, 'a returning visitor does not tell the agent again');
});

void test('a number left on a match link goes to the agent who sent it, and is joined to the link', async () => {
  const { state, service } = setup({ mode: 'manual', agents: [AGENT, OTHER] });
  state.matchLinks.push({ id: 'link-1', token: 'abcdefghjk23', agentId: OTHER });
  const origin = { utmSource: 'link', utmMedium: 'match_link', utmCampaign: 'abcdefghjk23' };
  await service.requestUnverified(AGENCY, { ...input, origin, askedFrom: 'match_link' }, null);
  assert.equal(state.rows[0]!.agentId, OTHER);
  assert.equal(state.rows[0]!.askedFrom, 'match_link');
  assert.equal(state.matchLinks[0]!.leadId, state.rows[0]!.id);
  // The same campaign word without the page's own tag is an ordinary enquiry.
  await service.requestUnverified(
    AGENCY,
    { ...input, phone: '+8801812345678', origin: { utmCampaign: 'abcdefghjk23' } },
    null,
  );
  assert.equal(state.rows[1]!.agentId, null);
});

void test('a returning enquiry whose agent left gets a new one', async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  state.active.delete(AGENT);
  await service.start(AGENCY, input, null);
  assert.equal(state.rows[0]!.agentId, OTHER);
});

void test('a manual agency gives no agent and tells the admins', async () => {
  const { state, service } = setup({ mode: 'manual' });
  await service.start(AGENCY, input, null);
  assert.equal(state.rows[0]!.agentId, null);
  assert.deepEqual(
    state.notes.map((x) => x.to),
    [ADMIN],
  );
});

void test('an unverified enquiry is kept as a call request and answers with its reference, a ticket and the numbers', async () => {
  const { state, service } = setup();
  const result = await service.requestUnverified(AGENCY, input, null);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]!.office, null, 'no office is needed');
  assert.equal(state.rows[0]!.verified, false);
  assert.equal(state.rows[0]!.callback, true);
  assert.equal(state.rows[0]!.source, 'qr');
  assert.equal(state.notes[0]!.template, 'lead.callback');
  assert.equal(result.reference, state.rows[0]!.reference);
  assert.equal(result.verified, false);
  assert.equal(result.returning, false);
  assert.deepEqual(
    [result.adviserPhone, result.whatsappPhone],
    [NUMBERS.adviserPhone, NUMBERS.whatsappPhone],
  );
  assert.ok(
    state.rows[0]!.ticketHash && state.rows[0]!.ticketHash !== result.ticket,
    'only a hash is kept',
  );
  // The ticket works for the next step.
  await service.act(AGENCY, result.reference, { ticket: result.ticket, action: 'whatsapp' });
  assert.equal(state.rows[0]!.chosen, 'whatsapp');
  // The same number asking again only adds a visit, says nothing about the earlier one, and gets a working ticket.
  const again = await service.requestUnverified(AGENCY, input, null);
  assert.equal(state.rows.length, 1);
  assert.equal(state.notes.length, 1);
  assert.equal(again.returning, false);
  assert.equal(again.reference, result.reference);
  await service.act(AGENCY, again.reference, { ticket: again.ticket, action: 'adviser' });
  assert.equal(state.rows[0]!.chosen, 'adviser');
  // Proving it later continues the same enquiry.
  const proved = await service.start(AGENCY, input, null);
  assert.equal(proved.reference, state.rows[0]!.reference);
  assert.equal(proved.callbackRequested, true);
});

void test('a branch page may still attach its office silently', async () => {
  const { state, service } = setup();
  await service.requestUnverified(AGENCY, { ...input, office: 1 }, null);
  assert.equal(state.rows[0]!.office, 'Gulshan');
});

void test('an unproved request never takes the ticket of a visitor who proved the number', async () => {
  const { state, service } = setup();
  const proved = await service.start(AGENCY, input, null);
  const stranger = await service.requestUnverified(AGENCY, input, null);
  assert.equal(stranger.returning, false, 'nothing says the number asked before');
  await assert.rejects(
    service.act(AGENCY, stranger.reference, { ticket: stranger.ticket, action: 'adviser' }),
    (e: AppError) => e.status === 404,
  );
  await service.act(AGENCY, proved.reference, { ticket: proved.ticket, action: 'adviser' });
  assert.equal(state.rows[0]!.chosen, 'adviser');
});

void test('a registration by email is kept as a call request marked as coming from the form, once per number', async () => {
  const { state, service } = setup();
  await service.registrationStarted(
    AGENCY,
    { ...input, email: 'nina@example.com', origin: { referrer: 'https://msbd-old.test/' } },
    null,
  );
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]!.callback, true);
  assert.equal(state.rows[0]!.verified, false);
  assert.equal(state.rows[0]!.email, 'nina@example.com');
  assert.equal(state.rows[0]!.source, 'old_site');
  assert.ok(state.rows[0]!.registration);
  assert.equal(state.notes[0]!.template, 'lead.callback');
  // Registering again (or a talk-to-an-adviser enquiry first) reuses the open enquiry of the number.
  await service.registrationStarted(AGENCY, input, null);
  assert.equal(state.rows.length, 1);
  assert.equal(state.notes.length, 1);
});

void test('leadFromRegistration names the person registering, keeps the number, email and source, and needs a number', () => {
  const base = {
    email: 'abba@example.com',
    password: 'x'.repeat(12),
    displayName: 'Abba Rahman',
    locale: 'en' as const,
    acceptTerms: true as const,
    acceptPrivacy: true as const,
    onBehalfOfOther: true,
    confirmAuthority: true,
    origin: { utmSource: 'facebook' },
  };
  assert.equal(leadFromRegistration(base), null);
  const lead = leadFromRegistration({
    ...base,
    details: { phone: '+447700900123', countryCode: 'united_kingdom' } as never,
  })!;
  assert.equal(lead.name, 'Abba Rahman');
  assert.equal(lead.phone, '+447700900123');
  assert.equal(lead.email, 'abba@example.com');
  assert.equal(lead.country, 'GB');
  assert.deepEqual(lead.origin, { utmSource: 'facebook' });
  const bd = leadFromRegistration({
    ...base,
    details: { phone: '+8801712345678', countryCode: 'united_kingdom' } as never,
  })!;
  assert.equal(bd.country, 'BD');
});

void test('asking for a code saves the lead at once; typing it later proves the same enquiry', async () => {
  const { state, service } = setup();
  await service.codeAsked(
    AGENCY,
    { ...input, origin: { referrer: 'https://msbd-old.test/contact' } },
    null,
  );
  assert.equal(state.rows.length, 1);
  const lead = state.rows[0]!;
  assert.equal(lead.mode, 'code');
  assert.equal(lead.source, 'old_site', 'the old-site address from the settings is used');
  assert.equal(lead.verified, false);
  assert.equal(lead.callback, false);
  assert.equal(lead.agentId, AGENT, 'an agent is chosen so someone can call');
  assert.equal(state.notes.length, 0, 'nobody is told for a code alone');
  // Asking again (resend) marks the same enquiry.
  await service.codeAsked(AGENCY, input, null);
  assert.equal(state.rows.length, 1);
  assert.equal(lead.codeSent, 2);
  // Typing the code: the same reference, a first proof (not a return), and now the agent is told.
  const proved = await service.start(AGENCY, input, null);
  assert.equal(proved.reference, lead.reference);
  assert.equal(proved.returning, false);
  assert.equal(lead.verified, true);
  assert.equal(lead.visits, 1);
  assert.equal(lead.source, 'old_site', 'where it came from stays');
  assert.deepEqual(state.notes, [{ to: AGENT, template: 'lead.new', reference: lead.reference }]);
  assert.deepEqual(
    state.events.map((e) => e.type),
    ['lead.created', 'lead.verified'],
  );
});

void test('a code asked for, then the code never came: one call request, one visit, staff told once', async () => {
  const { state, service } = setup();
  await service.codeAsked(AGENCY, input, null);
  await service.requestUnverified(AGENCY, input, null);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]!.callback, true);
  assert.equal(state.rows[0]!.visits, 1);
  assert.deepEqual(
    state.notes.map((x) => x.template),
    ['lead.callback'],
  );
  // Proving it afterwards does not announce a new enquiry again.
  await service.start(AGENCY, input, null);
  assert.equal(state.notes.length, 1);
});

void test('the code request saves the lead only with a name, and before the text is sent', async () => {
  const calls: string[] = [];
  const process = new ConsultationProcess(
    {
      start: async () => ({}) as never,
      codeAsked: async (_a, details) => void calls.push(`save:${details.name}`),
      requestUnverified: async () => {
        calls.push('unverified');
        return {} as never;
      },
    },
    {
      sendLeadCode: async () => {
        calls.push('send');
        throw new AppError(429, 'CODE_RATE_LIMITED');
      },
      checkLeadCode: async () => undefined as never,
    },
  );
  const context = { agencyId: AGENCY, agencyName: 'MSBD' };
  await assert.rejects(
    process.sendCode(context, consultationCodeSchema.parse({ ...input, locale: 'bn' }), null),
    (e: AppError) => e.code === 'CODE_RATE_LIMITED',
  );
  assert.deepEqual(
    calls,
    ['save:Rahima', 'send'],
    'the lead is kept even when the text is refused',
  );
  calls.length = 0;
  await assert.rejects(
    process.sendCode(
      context,
      consultationCodeSchema.parse({ phone: '01712345678', locale: 'en' }),
      null,
    ),
  );
  assert.deepEqual(calls, ['send'], 'no name (an older page): only the code');
});

const savedResult = {
  reference: '7KQ3-9XAB',
  adviserPhone: NUMBERS.adviserPhone,
  whatsappPhone: NUMBERS.whatsappPhone,
  ticket: 't'.repeat(43),
  verified: false,
  returning: false,
  callbackRequested: true,
  visitRequested: false,
};

void test('with text messages off the form saves the enquiry at once and answers with the numbers, no code', async () => {
  const calls: string[] = [];
  const process = new ConsultationProcess(
    {
      start: async () => ({}) as never,
      codeAsked: async () => void calls.push('codeAsked'),
      requestUnverified: async (_a, details) => {
        calls.push(`unverified:${details.name}:${details.heardFrom}`);
        return savedResult;
      },
    },
    undefined,
    { send: async () => (calls.push('email'), {}) as never, check: async () => undefined },
  );
  const context = { agencyId: AGENCY, agencyName: 'MSBD' };
  const outcome = await process.sendCode(
    context,
    consultationCodeSchema.parse({ ...input, heardFrom: 'friend', locale: 'bn' }),
    null,
  );
  assert.deepEqual(outcome, { status: 'saved', ...savedResult });
  assert.deepEqual(calls, ['unverified:Rahima:friend'], 'no code is sent, the lead is saved once');
  // A visitor abroad is not sent an email code either while codes are off.
  calls.length = 0;
  const abroad = await process.sendCode(
    context,
    consultationCodeSchema.parse({
      ...input,
      phone: '+447700900123',
      country: 'GB',
      email: 'a@example.com',
      locale: 'en',
    }),
    null,
  );
  assert.equal(abroad.status, 'saved');
  assert.deepEqual(calls, ['unverified:Rahima:undefined']);
  // Without a name (an older page) nothing can be saved.
  await assert.rejects(
    process.sendCode(
      context,
      consultationCodeSchema.parse({ phone: '01712345678', locale: 'en' }),
      null,
    ),
    (e: AppError) => e.code === 'PHONE_NOT_CONFIGURED',
  );
});

void test('with text messages on the code is sent; a text that cannot go saves the enquiry unverified instead', async () => {
  const calls: string[] = [];
  let failure: AppError | null = null;
  const process = new ConsultationProcess(
    {
      start: async () => ({}) as never,
      codeAsked: async () => void calls.push('codeAsked'),
      requestUnverified: async () => (calls.push('unverified'), savedResult),
    },
    {
      sendLeadCode: async () => {
        calls.push('send');
        if (failure) throw failure;
        return { resendAfter: 60, expiresIn: 300 };
      },
      checkLeadCode: async () => undefined as never,
    },
  );
  const context = { agencyId: AGENCY, agencyName: 'MSBD' };
  const form = consultationCodeSchema.parse({ ...input, locale: 'bn' });
  assert.deepEqual(await process.sendCode(context, form, null), {
    status: 'code_sent',
    resendAfter: 60,
    expiresIn: 300,
  });
  assert.deepEqual(calls, ['codeAsked', 'send'], 'no number is given before the code is typed');
  calls.length = 0;
  failure = new AppError(502, 'SMS_UNAVAILABLE');
  assert.deepEqual(await process.sendCode(context, form, null), {
    status: 'saved',
    ...savedResult,
  });
  assert.deepEqual(calls, ['codeAsked', 'send', 'unverified']);
  // Too many codes is the visitor's to wait out, not a reason to skip the check.
  calls.length = 0;
  failure = new AppError(429, 'CODE_RATE_LIMITED');
  await assert.rejects(
    process.sendCode(context, form, null),
    (e: AppError) => e.code === 'CODE_RATE_LIMITED',
  );
  assert.deepEqual(calls, ['codeAsked', 'send']);
});

void test('next steps need the ticket: call me and visit tell the agent once, who-for is saved', async () => {
  const { state, service } = setup();
  const result = await service.start(AGENCY, input, null);
  const act = (action: 'callback' | 'call' | 'visit' | 'whatsapp', extra = {}) =>
    service.act(AGENCY, result.reference, { ticket: result.ticket, action, ...extra });
  await assert.rejects(
    service.act(AGENCY, result.reference, { ticket: 'x'.repeat(43), action: 'callback' }),
    (e: AppError) => e.status === 404,
  );
  await act('callback', { forWhom: 'child' });
  await act('callback');
  await act('visit', { visitTime: 'morning' });
  await act('visit', { visitTime: 'afternoon' });
  await act('whatsapp');
  await act('call');
  const lead = state.rows[0]!;
  assert.deepEqual(
    [lead.callback, lead.visit, lead.whatsappOpened, lead.called, lead.forWhom],
    [true, 'afternoon', true, true, 'child'],
  );
  assert.equal(state.notes.filter((x) => x.template === 'lead.callback').length, 2);
  assert.deepEqual(
    state.events.map((e) => e.type),
    [
      'lead.created',
      'lead.callback_requested',
      'lead.visit_requested',
      'lead.option_chosen',
      'lead.option_chosen',
    ],
  );
});

void test('the option picked after saving is recorded on the enquiry, the latest one, with an event only on a change', async () => {
  const { state, service } = setup();
  const result = await service.requestUnverified(AGENCY, input, null);
  const act = (action: 'adviser' | 'call' | 'whatsapp') =>
    service.act(AGENCY, result.reference, { ticket: result.ticket, action });
  await act('adviser');
  assert.equal(state.rows[0]!.chosen, 'adviser');
  assert.equal(state.rows[0]!.called, false, 'showing the number is not dialling it');
  await act('call');
  assert.equal(state.rows[0]!.chosen, 'adviser');
  assert.equal(state.rows[0]!.called, true);
  await act('whatsapp');
  assert.equal(state.rows[0]!.chosen, 'whatsapp');
  assert.equal(state.rows[0]!.whatsappOpened, true);
  assert.deepEqual(
    state.events.filter((e) => e.type === 'lead.option_chosen').length,
    2,
    'adviser, then whatsapp; pressing call after adviser is no change',
  );
  assert.equal(
    consultationActionSchema.parse({ ticket: 'a'.repeat(43), action: 'adviser' }).action,
    'adviser',
  );
});

void test('an old ticket stops working once the same number proves it again', async () => {
  const { service } = setup();
  const first = await service.start(AGENCY, input, null);
  await service.start(AGENCY, input, null);
  await assert.rejects(
    service.act(AGENCY, first.reference, { ticket: first.ticket, action: 'callback' }),
    (e: AppError) => e.status === 404,
  );
});

void test('agents read and work only their own enquiries; members none; admins all and can reassign', async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  const id = state.rows[0]!.id;
  assert.equal((await service.list(actor('agent', AGENT), {})).length, 1);
  assert.equal((await service.list(actor('agent', OTHER), {})).length, 0);
  assert.equal((await service.list(actor('admin', ADMIN), {})).length, 1);
  await assert.rejects(service.list(actor('member', ADMIN), {}), (e: AppError) => e.status === 403);
  await assert.rejects(
    service.update(actor('agent', OTHER), id, { status: 'contacted' }, 'c'),
    (e: AppError) => e.status === 404,
  );
  await service.update(actor('agent', AGENT), id, { status: 'contacted' }, 'c');
  assert.equal(state.rows[0]!.status, 'contacted');
  await assert.rejects(
    service.assign(actor('agent', AGENT), id, OTHER, 'c'),
    (e: AppError) => e.status === 403,
  );
  await service.assign(actor('admin', ADMIN), id, OTHER, 'c');
  assert.equal(state.rows[0]!.agentId, OTHER);
  assert.equal(state.notes.at(-1)!.to, OTHER);
  await assert.rejects(
    service.assign(actor('admin', ADMIN), id, '99999999-9999-4999-8999-999999999999', 'c'),
    (e: AppError) => e.status === 404,
  );
});

void test('an enquiry joins the one client with its number when staff read the list', async () => {
  const { state, service } = setup();
  await service.start(AGENCY, input, null);
  await service.start(AGENCY, { ...input, phone: '+8801811111111' }, null);
  state.clients.push(
    { id: 'p-1', code: 'M1000001', agentId: AGENT, phones: [PHONE] },
    // A parent's number on two children's profiles: never linked automatically.
    { id: 'p-2', code: 'M1000002', agentId: AGENT, phones: ['+8801811111111'] },
    { id: 'p-3', code: 'M1000003', agentId: AGENT, phones: ['+8801811111111'] },
  );
  await service.list(actor('admin', ADMIN), {});
  assert.deepEqual(state.rows[0]!.client, { profileId: 'p-1', method: 'auto' });
  assert.equal(state.rows[1]!.client, undefined);
  assert.equal(state.events.filter((e) => e.type === 'lead.linked').length, 1);
  // Reading again links nothing new.
  await service.list(actor('admin', ADMIN), {});
  assert.equal(state.events.filter((e) => e.type === 'lead.linked').length, 1);
});

void test('staff link by member code; only an admin undoes a link, and it is not redone automatically', async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  const id = state.rows[0]!.id;
  state.clients.push({ id: 'p-1', code: 'M1000001', agentId: AGENT, phones: [PHONE] });
  state.clients.push({ id: 'p-9', code: 'M1000009', agentId: OTHER, phones: [] });
  await assert.rejects(
    service.linkClient(actor('agent', OTHER), id, 'M1000001', 'c'),
    (e: AppError) => e.status === 404,
    "another agent's enquiry goes only to a client of one's own",
  );
  await assert.rejects(
    service.linkClient(actor('agent', AGENT), id, 'M7777777', 'c'),
    (e: AppError) => e.code === 'PROFILE_NOT_FOUND',
  );
  await service.linkClient(actor('agent', AGENT), id, 'M1000009', 'c');
  await assert.rejects(
    service.linkClient(actor('agent', OTHER), id, 'M1000009', 'c'),
    (e: AppError) => e.status === 404,
    "a linked enquiry of another agent's cannot be moved by an agent",
  );
  assert.deepEqual(state.rows[0]!.client, { profileId: 'p-9', method: 'staff' });
  await assert.rejects(
    service.unlinkClient(actor('agent', AGENT), id, 'c'),
    (e: AppError) => e.status === 403,
  );
  await service.unlinkClient(actor('admin', ADMIN), id, 'c');
  await service.list(actor('admin', ADMIN), {});
  assert.equal(state.rows[0]!.client, null, 'an undone link is not made again by the number');
  assert.deepEqual(
    state.events.map((e) => e.type).filter((t) => t.startsWith('lead.') && t.includes('link')),
    ['lead.linked', 'lead.unlinked'],
  );
});

void test('an agent links an unlinked enquiry of another agent to the client they just created', async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  const id = state.rows[0]!.id;
  assert.equal(state.rows[0]!.agentId, AGENT);
  state.clients.push({ id: 'p-9', code: 'M1000009', agentId: OTHER, phones: [] });
  await service.linkClient(actor('agent', OTHER), id, 'M1000009', 'c');
  assert.deepEqual(state.rows[0]!.client, { profileId: 'p-9', method: 'staff' });
  assert.equal(state.rows[0]!.agentId, AGENT, 'the enquiry stays with its agent');
});

void test('the office looks up an enquiry by exact reference or full number, never by partial text', async () => {
  const { state, service } = setup();
  const lookups = state.lookups;
  assert.deepEqual(await service.lookup(actor('agent', AGENT), 'abcd efgh'), []);
  assert.deepEqual(lookups.at(-1), { reference: 'ABCD-EFGH', phone: null });
  await service.lookup(actor('admin', ADMIN), '01711-000000');
  assert.deepEqual(lookups.at(-1), { reference: null, phone: '+8801711000000' });
  const before = lookups.length;
  assert.deepEqual(await service.lookup(actor('agent', AGENT), 'Rahima'), []);
  assert.equal(lookups.length, before, 'a name is not looked up');
  await assert.rejects(
    service.lookup(actor('member', 'm-1'), '01711000000'),
    (e: AppError) => e.status === 403,
  );
});

void test("a client's enquiries: the admin or the client's own agent", async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  state.clients.push({ id: 'p-1', code: 'M1000001', agentId: AGENT, phones: [PHONE] });
  assert.equal((await service.ofClient(actor('agent', AGENT), 'p-1')).length, 1);
  assert.equal((await service.ofClient(actor('admin', ADMIN), 'p-1')).length, 1);
  await assert.rejects(
    service.ofClient(actor('agent', OTHER), 'p-1'),
    (e: AppError) => e.code === 'PROFILE_NOT_FOUND',
  );
  await assert.rejects(
    service.ofClient(actor('admin', ADMIN), 'missing'),
    (e: AppError) => e.status === 404,
  );
});

void test('a call written down stops the follow-up; reaching the person moves the enquiry on', async () => {
  const { state, service } = setup({ agents: [AGENT, OTHER] });
  await service.start(AGENCY, input, null);
  const id = state.rows[0]!.id;
  await assert.rejects(
    service.addCall(actor('agent', OTHER), id, { outcome: 'no_answer' }, 'c'),
    (e: AppError) => e.status === 404,
  );
  let lead = await service.addCall(actor('agent', AGENT), id, { outcome: 'no_answer' }, 'c');
  assert.equal(state.rows[0]!.status, 'new', 'no answer: still new, but tried');
  assert.equal(lead.followUp.state, 'contacted');
  lead = await service.addCall(actor('agent', AGENT), id, { outcome: 'interested' }, 'c');
  assert.equal(state.rows[0]!.status, 'contacted');
  assert.deepEqual(state.rows[0]!.callLog, ['no_answer', 'interested']);
  await assert.rejects(
    service.addCall(
      actor('agent', AGENT),
      id,
      { outcome: 'call_later', callAgainAt: '2026-11-20T10:00:00.000Z' },
      'c',
    ),
    (e: AppError) => e.status === 400,
    'a time to call again must be ahead',
  );
});

void test('nobody called in time: the agent is reminded once, then the admins are told once', async () => {
  let now = new Date('2026-11-21T07:30:00Z'); // 13:30 in Bangladesh: 30 minutes past the 2-hour limit
  const { state, service } = setup({ now: () => now });
  await service.start(AGENCY, input, null);
  state.notes.length = 0;
  assert.equal(await service.remindOverdue(AGENCY, 'c'), 1);
  assert.deepEqual(state.notes, [
    { to: AGENT, template: 'lead.overdue', reference: state.rows[0]!.reference },
  ]);
  assert.equal(await service.remindOverdue(AGENCY, 'c'), 0, 'reminded once');
  now = new Date('2026-11-21T09:30:00Z'); // 15:30: past the second limit
  assert.equal(await service.remindOverdue(AGENCY, 'c'), 1);
  assert.deepEqual(
    state.notes.map((n) => n.to),
    [AGENT, ADMIN],
  );
  assert.equal(await service.remindOverdue(AGENCY, 'c'), 0, 'escalated once');
  assert.deepEqual(
    state.events.map((e) => e.type).filter((t) => t.startsWith('lead.follow_up')),
    ['lead.follow_up_reminded', 'lead.follow_up_escalated'],
  );
});

void test('an enquiry someone called is never reminded about', async () => {
  const { state, service } = setup({ now: () => new Date('2026-11-21T12:00:00Z') });
  await service.start(AGENCY, input, null);
  await service.addCall(actor('agent', AGENT), state.rows[0]!.id, { outcome: 'no_answer' }, 'c');
  state.notes.length = 0;
  assert.equal(await service.remindOverdue(AGENCY, 'c'), 0);
  assert.equal(state.notes.length, 0);
});

void test('where the visitor says they heard of us is kept beside the origin, never in its place', async () => {
  const { state, service } = setup();
  await service.codeAsked(AGENCY, { ...input, heardFrom: 'friend' }, null);
  assert.equal(state.rows[0]!.heardFrom, 'friend');
  assert.equal(state.rows[0]!.source, 'qr');
  assert.throws(() =>
    unverifiedInputSchema.parse({ name: 'Rahima', phone: '01712345678', heardFrom: 'tv' }),
  );
});

void test('a number left after a biodata download is a call request that says so', async () => {
  const { state, service } = setup();
  const details = unverifiedInputSchema.parse({
    name: 'Rahima',
    phone: '01712345678',
    askedFrom: 'biodata_maker',
  });
  await service.requestUnverified(AGENCY, details, null);
  assert.equal(state.rows[0]!.askedFrom, 'biodata_maker');
  assert.equal(state.rows[0]!.mode, 'callback');
  assert.equal(state.rows[0]!.verified, false);
  assert.throws(() => unverifiedInputSchema.parse({ ...details, askedFrom: 'elsewhere' }));
  // The Talk to us form leaves it empty.
  const plain = setup();
  await plain.service.requestUnverified(AGENCY, input, null);
  assert.equal(plain.state.rows[0]!.askedFrom, null);
});

void test('an email is optional on every path, kept when given, and updated by a returning visitor', async () => {
  const { state, service } = setup();
  // An empty box is no address; a bad one is refused; a good one is kept in lower case.
  assert.equal(
    unverifiedInputSchema.parse({ name: 'Rahima', phone: '01712345678', email: '  ' }).email,
    undefined,
  );
  assert.throws(() =>
    unverifiedInputSchema.parse({ name: 'Rahima', phone: '01712345678', email: 'not-an-email' }),
  );
  const parsed = unverifiedInputSchema.parse({
    name: 'Rahima',
    phone: '01712345678',
    email: ' Rahima@Example.COM ',
  });
  assert.equal(parsed.email, 'rahima@example.com');

  await service.codeAsked(AGENCY, { ...input, intent: 'whatsapp' }, null);
  assert.equal(state.rows[0]!.email, null);
  // The same number comes back with an address: the open enquiry keeps it, no second enquiry is made.
  await service.start(AGENCY, { ...input, email: 'rahima@example.com' }, null);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]!.email, 'rahima@example.com');
  // A later visit with the box empty does not clear it.
  await service.requestUnverified(AGENCY, input, null);
  assert.equal(state.rows[0]!.email, 'rahima@example.com');

  await service.requestUnverified(
    AGENCY,
    { ...input, phone: '+8801812345678', intent: 'visit', email: 'visit@example.com' },
    null,
  );
  assert.equal(state.rows[1]!.email, 'visit@example.com');
});

void test('the code is checked before anything is saved', async () => {
  const calls: string[] = [];
  const process = new ConsultationProcess(
    {
      start: async () => (calls.push('start'), {}) as never,
      codeAsked: async () => undefined,
      requestUnverified: async () => (calls.push('unverified'), {}) as never,
    },
    {
      sendLeadCode: async () => ({}) as never,
      checkLeadCode: async () => {
        calls.push('check');
        throw new AppError(400, 'CODE_INVALID');
      },
    },
  );
  await assert.rejects(
    process.submit(AGENCY, { ...input, code: '000000' } as never, null),
    (e: AppError) => e.code === 'CODE_INVALID',
  );
  assert.deepEqual(calls, ['check']);
});

void test('a next step and an unverified request read their input strictly', () => {
  assert.throws(() =>
    consultationActionSchema.parse({ ticket: 'a'.repeat(43), action: 'visit', visitTime: 'night' }),
  );
  assert.equal(
    consultationActionSchema.parse({ ticket: 'a'.repeat(43), action: 'whatsapp' }).action,
    'whatsapp',
  );
  assert.equal(
    unverifiedInputSchema.parse({ name: 'Rahima', phone: '01712345678' }).intent,
    'call',
  );
  assert.throws(() =>
    unverifiedInputSchema.parse({ name: 'Rahima', phone: '01712345678', code: '123456' }),
  );
});
