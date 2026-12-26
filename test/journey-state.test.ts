import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JourneyStateFacts } from '../src/bo/journey.js';
import { profileInputSchema } from '../src/bo/profile.js';
import { journeyState } from '../src/service/journey-state.js';

const blank = profileInputSchema(new Date()).parse({ profile: { fullName: 'Member name' } });
const registered: JourneyStateFacts = {
  data: blank,
  profileStatus: 'draft',
  hasAccount: true,
  verified: false,
  override: false,
  verificationStatus: null,
  beforeMatch: null,
  afterMatch: null,
  agreedTotal: false,
  paidBefore: 0,
  paidAfter: 0,
  pendingPayment: false,
  openBefore: 0,
  hasPublishedFile: false,
  fileStatus: null,
  hasPublishedPhoto: false,
  photoReview: null,
  visibility: null,
  trialEnabled: true,
  hasReleased: false,
  hasConnection: false,
  hasMeeting: false,
  matched: false,
};
const feeAgreed = { ...registered, agreedTotal: true, beforeMatch: 4000, afterMatch: 6500 };
const activated = { ...feeAgreed, paidBefore: 4000 };
const published = { ...activated, profileStatus: 'active' as const };

await test('the journey uses the highest current milestone behind the activation gate', () => {
  const stages = [
    { ...registered, hasAccount: false },
    registered,
    feeAgreed,
    activated,
    published,
    { ...published, hasReleased: true },
    { ...published, hasConnection: true },
    { ...published, hasConnection: true, hasMeeting: true },
    { ...published, matched: true },
    { ...published, matched: true, paidAfter: 6500 },
  ];
  assert.deepEqual(
    stages.map((facts) => journeyState(facts).stage),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(journeyState({ ...published, paidBefore: 0, hasMeeting: true }).stage, 2);
});

const withPreferences = profileInputSchema(new Date()).parse({
  profile: { fullName: 'Member name' },
  preferences: { ageMin: 22, ageMax: 32 },
});

await test('identity and preferences open the three cards without activating an unset or unpaid fee', () => {
  const verified = journeyState({ ...registered, verified: true, data: withPreferences });
  assert.equal(verified.trialOpen, true);
  assert.equal(
    journeyState({ ...registered, verified: true }).trialOpen,
    false,
    'no preferences given yet (owner, 7 December 2026)',
  );
  assert.equal(verified.activated, false);
  assert.deepEqual(verified.tracks.fee, { status: 'not_set' });
  assert.deepEqual(verified.missing, ['fee', 'biodata']);
  assert.deepEqual(journeyState({ ...feeAgreed, paidBefore: 1200, openBefore: 2800 }).tracks.fee, {
    status: 'due',
    amount: 2800,
  });
  // Only what is asked is due: the open window's amount, never the rest of the agreement.
  assert.deepEqual(journeyState({ ...feeAgreed, openBefore: 1500 }).tracks.fee, {
    status: 'due',
    amount: 1500,
  });
  // Part paid and nothing asked now: nothing to pay, so no Pay now (owner, 21 December 2026).
  assert.deepEqual(journeyState({ ...feeAgreed, paidBefore: 1200 }).tracks.fee, {
    status: 'not_set',
  });
  assert.equal(
    journeyState({ ...feeAgreed, verified: true, pendingPayment: true }).tracks.fee.status,
    'checking',
  );
  assert.equal(journeyState({ ...feeAgreed, beforeMatch: 0 }).activated, true);
  const override = journeyState({ ...registered, override: true });
  assert.equal(override.activated, true);
  assert.equal(override.trialOpen, false, 'no preferences');
  // The matches need no identity check and no payment, only the biodata sent with the preferences (owner, 26 December
  // 2026). A draft, or one sent back for a change, does not open them.
  const given = { ...registered, data: withPreferences };
  const opens = (status: JourneyStateFacts['profileStatus']) =>
    journeyState({ ...given, profileStatus: status }).trialOpen;
  assert.deepEqual(
    [opens('draft'), opens('pending_review'), opens('rejected'), opens('active')],
    [false, true, false, true],
  );
  assert.deepEqual(journeyState({ ...given, profileStatus: 'active' }).missing, ['fee']);
  // The identity check is optional: the first payment alone activates (owner, 26 December 2026).
  assert.equal(journeyState({ ...feeAgreed, paidBefore: 4000, verified: false }).activated, true);
  // Off at the agency: never open, and the identity page is not told about it.
  const off = journeyState({
    ...registered,
    verified: true,
    data: withPreferences,
    trialEnabled: false,
  });
  assert.equal(off.trialOpen, false);
  assert.equal(off.trialEnabled, false);
  // Paid: the cards stay (owner, 7 December 2026).
  assert.equal(journeyState({ ...published, data: withPreferences }).trialOpen, true);
  assert.deepEqual(override.missing, ['biodata']);
});

await test('answer progress counts required questions and keeps photo, file, preferences and identity independent', () => {
  assert.deepEqual(journeyState(registered).tracks, {
    identity: 'none',
    fee: { status: 'not_set' },
    biodataAnswers: { status: 'none' },
    biodataFile: 'none',
    preferences: 'not_answered',
    photo: 'none',
    visibility: null,
  });
  const progress = journeyState({
    ...registered,
    data: {
      ...blank,
      profile: { ...blank.profile, gender: 'female' },
      preferences: { ...blank.preferences, ageMin: 25 },
    },
    verificationStatus: 'pending',
    fileStatus: 'pending',
    photoReview: 'pending',
  }).tracks;
  assert.equal(progress.biodataAnswers.status, 'in_progress');
  assert.equal(
    progress.biodataAnswers.status === 'in_progress' && progress.biodataAnswers.requiredLeft,
    8,
  );
  assert.equal(progress.identity, 'checking');
  assert.equal(progress.biodataFile, 'checking');
  assert.equal(progress.preferences, 'answered');
  assert.equal(progress.photo, 'checking');
  assert.deepEqual(
    journeyState({
      ...registered,
      verificationStatus: 'rejected',
      fileStatus: 'rejected',
      photoReview: 'rejected',
      profileStatus: 'rejected',
    }).tracks,
    {
      identity: 'refused',
      fee: { status: 'not_set' },
      biodataAnswers: { status: 'needs_change' },
      biodataFile: 'received',
      preferences: 'not_answered',
      photo: 'refused',
      visibility: null,
    },
  );
  assert.equal(
    journeyState({ ...registered, profileStatus: 'pending_review' }).tracks.biodataAnswers.status,
    'sent',
  );
  const approved = journeyState({ ...published, hasPublishedFile: true, hasPublishedPhoto: true });
  assert.equal(approved.tracks.biodataFile, 'approved');
  assert.equal(approved.tracks.photo, 'approved');
});
