import type { JourneyAnswers, JourneyFee, JourneyState, JourneyStateFacts } from '../bo/journey.js';
import { missingRequired } from '../bo/profile.js';

/**
 * The before-match fee. It is `due` only while staff have asked for a payment the client can pay now (an open payment
 * window), for that amount: with "ask as you go" an unpaid part of an agreement that nobody asked for yet is not a
 * debt, so nothing asks the client to pay (owner, 21 December 2026). Until something is asked it reads as `not_set`
 * (the adviser will tell them).
 */
function feeStatus(facts: JourneyStateFacts): JourneyFee {
  if (facts.beforeMatch === null) return { status: 'not_set' };
  if (facts.beforeMatch - facts.paidBefore <= 0) return { status: 'paid' };
  if (facts.pendingPayment) return { status: 'checking' };
  if (facts.openBefore > 0) return { status: 'due', amount: facts.openBefore };
  return { status: 'not_set' };
}

const answered = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== '';

function answersStatus(facts: JourneyStateFacts): JourneyAnswers {
  const { profileStatus, data } = facts;
  if (profileStatus === 'pending_review') return { status: 'sent' };
  if (profileStatus === 'rejected') return { status: 'needs_change' };
  if (profileStatus === 'active' || profileStatus === 'paused' || profileStatus === 'matched')
    return { status: 'approved' };
  const requiredPaths = missingRequired(data);
  if (requiredPaths.length === 0) return { status: 'complete' };
  // Registration can supply a name and phone, and the profile has defaults before any answer.
  const { fullName, managedFor, nationalityCode, ...answers } = data.profile;
  void fullName;
  void managedFor;
  void nationalityCode;
  const { phone, email, ...contact } = data.contact;
  void phone;
  void email;
  if (![...Object.values(answers), ...Object.values(contact)].some(answered))
    return { status: 'none' };
  return { status: 'in_progress', requiredLeft: requiredPaths.length, requiredPaths };
}

function stageOf(
  facts: JourneyStateFacts,
  activated: boolean,
  live: boolean,
): JourneyState['stage'] {
  if (!activated) {
    if (facts.agreedTotal && facts.beforeMatch !== null && facts.afterMatch !== null) return 2;
    return facts.hasAccount ? 1 : 0;
  }
  if (facts.matched)
    return facts.afterMatch !== null && facts.paidAfter >= facts.afterMatch ? 9 : 8;
  if (!live) return 3;
  if (facts.hasMeeting) return 7;
  if (facts.hasConnection) return 6;
  return facts.hasReleased ? 5 : 4;
}

export function journeyState(facts: JourneyStateFacts): JourneyState {
  const identity = facts.verified
    ? 'verified'
    : facts.verificationStatus === 'pending'
      ? 'checking'
      : facts.verificationStatus === 'rejected'
        ? 'refused'
        : 'none';
  const fee = feeStatus(facts);
  const preferences = Object.values(facts.data.preferences).some(answered)
    ? 'answered'
    : 'not_answered';
  const biodataAnswers = answersStatus(facts);
  const approved = biodataAnswers.status === 'approved';
  const activated = facts.override || (identity === 'verified' && fee.status === 'paid');
  const missing: JourneyState['missing'] = [];
  if (!activated) {
    // The first payment comes before the identity check (owner, 26 December 2026).
    if (fee.status !== 'paid') missing.push('fee');
    if (identity !== 'verified') missing.push('identity');
  }
  if (!approved) missing.push('biodata');
  return {
    stage: stageOf(facts, activated, approved),
    tracks: {
      identity,
      fee,
      biodataAnswers,
      biodataFile: facts.hasPublishedFile
        ? 'approved'
        : facts.fileStatus === 'pending'
          ? 'checking'
          : facts.fileStatus === 'rejected'
            ? 'received'
            : 'none',
      preferences,
      photo: facts.hasPublishedPhoto
        ? 'approved'
        : facts.photoReview === 'pending'
          ? 'checking'
          : facts.photoReview === 'rejected'
            ? 'refused'
            : 'none',
      visibility: facts.visibility,
    },
    activated,
    trialEnabled: facts.trialEnabled,
    // My matches shows the three cards once the biodata is sent to the agency with the preferences given. The identity
    // check comes later, after the first payment (owner, 26 December 2026); the cards stay after the fee is paid.
    trialOpen:
      facts.trialEnabled &&
      preferences === 'answered' &&
      (identity === 'verified' || approved || biodataAnswers.status === 'sent'),
    missing,
  };
}
