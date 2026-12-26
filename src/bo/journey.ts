import type { ProfileData, ProfileStatus } from './profile.js';

/**
 * A client's journey (21 October 2026): one page that shows, with dates, what the agency has done for the client
 * and what each side is waiting for, so nobody has to wonder whether anyone is working on the case. It reads what
 * the platform already records (reviews, verification, assignments, released candidates, proposals, meetings,
 * matches, the terms of the service). Nothing here is new data about anyone else: another person is shown by
 * member code until they accepted a proposal, and by name after, the same rule as everywhere else. Staff see
 * names.
 */
export const JOURNEY_EVENT_KINDS = [
  'profile_submitted',
  'profile_approved',
  'profile_rejected',
  'verification_sent',
  'verification_approved',
  'verification_rejected',
  'agent_assigned',
  'candidates_released',
  'proposal_sent',
  'proposal_forwarded',
  'proposal_not_forwarded',
  'proposal_declined_by_them',
  'proposal_received',
  'proposal_declined_by_me',
  'proposal_accepted',
  'proposal_withdrawn',
  'contact_shared_by_me',
  'contact_shared_by_them',
  'meeting_scheduled',
  'meeting_done',
  'matched',
  'unmatched',
  'terms_recorded',
  'terms_confirmed',
] as const;
export type JourneyEventKind = (typeof JOURNEY_EVENT_KINDS)[number];

export interface JourneyPerson {
  memberCode: string;
  /** Null until the person accepted a proposal (and always shown to staff). */
  fullName: string | null;
}

export interface JourneyEvent {
  at: string;
  kind: JourneyEventKind;
  /** The other person, for a line that is about one. */
  with: JourneyPerson | null;
  /** How many, for released candidates. */
  count: number | null;
  /** An extra word: the agent's name for an assignment, the kind of a meeting. */
  detail: string | null;
}

export const WAIT_KINDS = [
  'profile_review',
  'verification',
  'proposal_review',
  'meeting_outcome',
  'answer_request',
  'confirm_terms',
  'their_answer',
] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

export interface JourneyWait {
  kind: WaitKind;
  /** Since when it has been waiting. */
  since: string;
  with: JourneyPerson | null;
}

export type JourneyFee =
  { status: 'not_set' | 'checking' | 'paid' } | { status: 'due'; amount: number };

export type JourneyAnswers =
  | { status: 'none' | 'complete' | 'sent' | 'needs_change' | 'approved' }
  | { status: 'in_progress'; requiredLeft: number; requiredPaths: string[] };

export interface JourneyState {
  stage: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  tracks: {
    identity: 'none' | 'checking' | 'verified' | 'refused';
    fee: JourneyFee;
    biodataAnswers: JourneyAnswers;
    biodataFile: 'none' | 'received' | 'checking' | 'approved';
    preferences: 'not_answered' | 'answered';
    photo: 'none' | 'checking' | 'approved' | 'refused';
    /** Who may see the member before an introduction (`bo/visibility.ts`), null until answered. */
    visibility: 1 | 2 | 3 | 4 | null;
  };
  activated: boolean;
  /** The agency switched the trial on (WP10); the identity page then says that three biodata open once it is verified. */
  trialEnabled: boolean;
  /** Trial on, identity verified and preferences given: the three cards show on My matches (and stay after paying). */
  trialOpen: boolean;
  missing: ('identity' | 'fee' | 'biodata')[];
}

/** Private inputs for deriving dashboard state. Only JourneyState is returned by the API. */
export interface JourneyStateFacts {
  data: ProfileData;
  profileStatus: ProfileStatus;
  hasAccount: boolean;
  verified: boolean;
  override: boolean;
  verificationStatus: string | null;
  beforeMatch: number | null;
  afterMatch: number | null;
  agreedTotal: boolean;
  paidBefore: number;
  paidAfter: number;
  pendingPayment: boolean;
  /** What staff asked for before the match and the client can pay now (open `registration` payment windows). */
  openBefore: number;
  hasPublishedFile: boolean;
  fileStatus: string | null;
  hasPublishedPhoto: boolean;
  photoReview: string | null;
  visibility: 1 | 2 | 3 | 4 | null;
  /** The agency setting trial.enabled. */
  trialEnabled: boolean;
  hasReleased: boolean;
  hasConnection: boolean;
  hasMeeting: boolean;
  matched: boolean;
}

type OfficeHours = { bn: string | null; en: string | null };
type OfficeName = { bn: string | null; en: string | null };

/**
 * The line a member rings while their adviser has no number of their own (owner, 26 December 2026): the default
 * adviser number from the agency settings first, the same one Talk to us gives. Without it, the agent's office,
 * then the public contact phone, then the first office with a phone. The default number belongs to no office, so
 * no office is named with it.
 */
export function officeLine(input: {
  defaultPhone: string | null;
  whatsappPhone: string | null;
  contactPhone: string | null;
  firstBranchPhone: string | null;
  hours: OfficeHours | null;
  office: {
    slug: string;
    name: OfficeName;
    phone: string | null;
    hours: OfficeHours | null;
  } | null;
}): Pick<Journey['profile'], 'officePhone' | 'officeWhatsapp' | 'officeHours' | 'office'> {
  const { defaultPhone, office, hours } = input;
  return {
    officePhone: defaultPhone ?? office?.phone ?? input.contactPhone ?? input.firstBranchPhone,
    officeWhatsapp: input.whatsappPhone,
    officeHours: defaultPhone ? (hours ?? office?.hours ?? null) : (office?.hours ?? hours),
    office: office && !defaultPhone ? { slug: office.slug, name: office.name } : null,
  };
}

export interface Journey {
  state: JourneyState;
  profile: {
    id: string;
    memberCode: string;
    fullName: string;
    status: string;
    /** Whether an agent looks after the client. False while an agency that assigns by hand has not chosen one. */
    hasAgent: boolean;
    /** The adviser's name, for the member's own page. Null while nobody is assigned. */
    adviserName: string | null;
    /** The number to call while the adviser has none of their own (see `officeLine`). */
    officePhone: string | null;
    /** The agency's WhatsApp number from the settings; null when not set (WhatsApp then goes to officePhone). */
    officeWhatsapp: string | null;
    /** When the office answers, as the admin wrote it in the agency settings (both languages); null when not set. */
    officeHours: { bn: string | null; en: string | null } | null;
    /** The office officePhone belongs to; null when the agent has none or the number is the agency's default. */
    office: { slug: string; name: { bn: string | null; en: string | null } } | null;
    /** The member already went through the welcome screens (on any device). */
    welcomeSeen: boolean;
    /** The work number of the agent who looks after the client, as the admin wrote it; null when not set. */
    adviserPhone: string | null;
  };
  /** The time promises the agency switched on (spec gap G2); null while they are off, so no time sentence shows. */
  promises: { reviewDays: number; firstMatchesDays: number } | null;
  summary: {
    released: number;
    proposalsSent: number;
    proposalsReceived: number;
    accepted: number;
    meetings: number;
  };
  /**
   * The last seven days, counts only (WP11, 8 December 2026). `sentToYou`: profiles the adviser released to the
   * client. `shownToFamilies`: distinct families the client's biodata was shown to (released into their window, or
   * seen as one of their three trial cards). Never who.
   */
  week: { sentToYou: number; shownToFamilies: number };
  /** What each side owes. The agency's list is what a client is entitled to see answered. */
  waiting: {
    onAgency: JourneyWait[];
    onYou: JourneyWait[];
    onOthers: JourneyWait[];
  };
  /** Newest first, at most `JOURNEY_LIMIT`. */
  events: JourneyEvent[];
}

export const JOURNEY_LIMIT = 150;
