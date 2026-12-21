import { z } from 'zod';
import { declineReasonSchema } from './decline.js';
import type { MatchItem } from './matches.js';

/**
 * Connection requests and the inbox (slice 3.F, docs/features/discovery-loop.md).
 *
 * - A client asks to connect with someone in their window. Two people asking each other end as one
 *   accepted connection. A declined pair stays declined. A pending request can be withdrawn and asked
 *   again.
 * - The other person is told in their inbox. A client managed by an agent has no login, so the
 *   agent is told, and answers for them.
 * - Contact details stay private. After a connection is accepted, each person may share theirs with
 *   the other, each on their own say.
 */
const fail = (key: string) => ({ error: key });

/**
 * `in_review`: the request waits for the agent who looks after the person asked. Approving it makes
 * it `pending` (the person asked sees it); rejecting it ends it as `declined`.
 */
export const CONNECTION_STATUSES = [
  'in_review',
  'pending',
  'accepted',
  'declined',
  'withdrawn',
] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** received: waiting for my answer. sent: waiting for theirs. connected: accepted. */
export const CONNECTION_BOXES = ['received', 'sent', 'connected'] as const;
export type ConnectionBox = (typeof CONNECTION_BOXES)[number];

export const MAX_CONNECTION_PAGE = 50;
export const DEFAULT_CONNECTION_PAGE = 20;

const pageSize = z.coerce
  .number(fail('invalid'))
  .int(fail('invalid'))
  .min(1, fail('outOfRange'))
  .max(MAX_CONNECTION_PAGE, fail('outOfRange'))
  .default(DEFAULT_CONNECTION_PAGE);

export const connectionListQuerySchema = z
  .object({
    box: z.enum(CONNECTION_BOXES, fail('invalidOption')).default('received'),
    limit: pageSize,
    after: z.string().max(300, fail('tooLong')).optional(),
  })
  .strict();
export type ConnectionListQuery = z.output<typeof connectionListQuerySchema>;

export const NOTIFICATION_GROUPS = [
  'requests',
  'answers',
  'contact',
  'reviews',
  'updates',
  'chats',
] as const;
const day = z.string(fail('invalid')).regex(/^\d{4}-\d{2}-\d{2}$/, fail('invalid'));

/**
 * The inbox page, narrowed by any of: a group of lines, read or unread, a first and last day, a
 * search for a member code or name, and (staff) one client.
 */
export const notificationQuerySchema = z
  .object({
    limit: pageSize,
    after: z.string().max(300, fail('tooLong')).optional(),
    group: z.enum(NOTIFICATION_GROUPS, fail('invalidOption')).optional(),
    read: z.enum(['read', 'unread'], fail('invalidOption')).optional(),
    from: day.optional(),
    to: day.optional(),
    q: z.string().trim().min(1, fail('required')).max(60, fail('tooLong')).optional(),
    client: z.uuid(fail('invalid')).optional(),
  })
  .strict();
export type NotificationQuery = z.output<typeof notificationQuerySchema>;

/** What the inbox is narrowed by, ready for the query (null when not used). */
export interface NotificationFilter {
  kinds: NotificationKind[] | null;
  read: boolean | null;
  from: string | null;
  to: string | null;
  text: string | null;
  client: string | null;
}

/** The kinds of line in each group the inbox can be narrowed to. */
export const NOTIFICATION_GROUP_KINDS: Record<
  (typeof NOTIFICATION_GROUPS)[number],
  NotificationKind[]
> = {
  requests: [
    'connection_request',
    'connection_forwarded',
    'connection_review',
    'connection_review_reminder',
    'connection_sent',
    'connection_unavailable',
    'connection_withdrawn',
    'connection_matched',
  ],
  answers: ['connection_accepted', 'connection_declined'],
  contact: ['contact_shared'],
  reviews: ['review_requested', 'review_decided'],
  updates: [
    'candidates_released',
    'client_assigned',
    'client_update',
    'client_added',
    'lead_new',
    'payment_claim_received',
    'payment_claim_confirmed',
    'payment_claim_rejected',
    'payment_reversed',
    'lead_callback',
    'lead_overdue',
    'package_ending',
    'package_expired',
    'match_requested',
    'match_later_requested',
    'match_later_decided',
    'match_side_ready',
    'match_recorded',
    'pass_requested',
    'deletion_requested',
    'concern_reported',
    'concern_resolved',
    'staff_joined',
    'meeting_update',
    'meeting_reminder',
    'guardian_request',
    'guardian_advice',
    'guardian_answer',
  ],
  chats: ['chat_requested', 'chat_accepted', 'chat_message', 'chat_reported', 'chat_invited'],
};

/** The lines to mark as read. No `ids` means every unread line. */
export const markReadSchema = z
  .object({
    ids: z
      .array(z.uuid(fail('invalid')))
      .min(1, fail('invalid'))
      .max(100, fail('tooLong'))
      .optional(),
  })
  .strict();

/** A short note may travel with a request. It is kept short so it stays an introduction. */
export const MAX_NOTE_WORDS = 40;
export const MAX_NOTE_LENGTH = 300;

const noteSchema = z
  .string(fail('invalid'))
  .trim()
  .min(1, fail('required'))
  .max(MAX_NOTE_LENGTH, fail('tooLong'))
  .refine((text) => text.split(/\s+/).length <= MAX_NOTE_WORDS, fail('tooLong'));

export const sendRequestSchema = z
  .object({
    candidateId: z.uuid(fail('invalid')),
    note: noteSchema.optional(),
    /** Talk through the adviser instead of sharing contact details when the request is accepted. */
    contactViaAdviser: z.boolean(fail('invalid')).optional(),
  })
  .strict();

export const reviewSchema = z
  .object({ decision: z.enum(['approve', 'reject'], fail('invalidOption')) })
  .strict();

export const reviewQueueQuerySchema = z
  .object({ limit: pageSize, after: z.string().max(300, fail('tooLong')).optional() })
  .strict();
export type ReviewQueueQuery = z.output<typeof reviewQueueQuerySchema>;
export const respondSchema = z
  .object({
    response: z.enum(['accept', 'decline'], fail('invalidOption')),
    /** Why, when declining. Optional and private to the agency (see bo/decline.ts). */
    reason: declineReasonSchema.optional(),
    /** When accepting: talk through the adviser instead of sharing contact details at once. */
    contactViaAdviser: z.boolean(fail('invalid')).optional(),
  })
  .strict()
  .refine((value) => value.reason === undefined || value.response === 'decline', {
    path: ['reason'],
    message: 'invalid',
  })
  .refine((value) => value.contactViaAdviser !== true || value.response === 'accept', {
    path: ['contactViaAdviser'],
    message: 'invalid',
  });

/** A profile as the connection code needs it. */
export interface ProfileLite {
  id: string;
  status: string;
  serviceMode: 'self_service' | 'assisted';
  ownerId: string | null;
  assignedAgentId: string | null;
}

/** The account that is told when something happens to this profile: its owner, or the agent who looks after it. */
export const recipientOf = (profile: ProfileLite): string | null =>
  profile.serviceMode === 'self_service' ? profile.ownerId : profile.assignedAgentId;

/** A connection as stored. */
export interface ConnectionRecord {
  id: string;
  fromProfileId: string;
  toProfileId: string;
  status: ConnectionStatus;
  fromShared: boolean;
  toShared: boolean;
}

/** What happened when a client asked to connect. `requested` also covers a request now waiting for review. */
export type SendOutcome = 'requested' | 'accepted' | 'unchanged';

export interface SendResult {
  outcome: SendOutcome;
  connectionId: string;
  status: ConnectionStatus;
}

/** One connection in a list, with the other person as the viewer may see them. */
export interface ConnectionRow {
  connectionId: string;
  status: ConnectionStatus;
  direction: 'sent' | 'received';
  createdAt: string;
  respondedAt: string | null;
  iShared: boolean;
  theyShared: boolean;
  /** The short note the asker added, when there is one and the viewer is the person asked. */
  note: string | null;
  position: string;
  /** When the match with this person was recorded (a standing match), else null. */
  matchedAt: string | null;
  /** What the client's guardian advised about this proposal, if they did. */
  guardianAdvice: { advice: 'supportive' | 'concerned'; note: string | null; at: string } | null;
  profile: MatchItem;
}

export interface ConnectionPage {
  items: ConnectionRow[];
  next: string | null;
}

export type NotificationKind =
  | 'connection_request'
  | 'connection_accepted'
  | 'connection_declined'
  /** The asker: the agent of the person asked approved the request; it now waits for their answer. */
  | 'connection_forwarded'
  /** The other side of an accepted connection shared their contact details. */
  | 'contact_shared'
  /** An admin: a person accepted their staff invitation. */
  | 'staff_joined'
  /** Staff: a request for a client of theirs waits for their review. */
  | 'connection_review'
  /** Staff: a request has waited for review for a while. */
  | 'connection_review_reminder'
  /** Staff: a client they look after sent a proposal to another family (the asker's own agent is told). */
  | 'connection_sent'
  /** A request was withdrawn because the person asked matched with another participant. */
  | 'connection_matched'
  /** A request was withdrawn because the person asked is no longer available (paused or closed). */
  | 'connection_unavailable'
  /** The person who asked took a request back after the other person had been shown it. */
  | 'connection_withdrawn'
  /** Staff: something was sent for review (a profile, a change, a photo or a CV). */
  | 'review_requested'
  /** A request that was sent for review (profile, change, photo or CV) was approved or rejected. */
  | 'review_decided'
  /** A client who signs in: new profiles were released to them. */
  | 'candidates_released'
  /** An agent: a new client was given to them. */
  | 'client_assigned'
  /** Staff: a website enquiry was given to them (or, with no adviser, to every admin). `what` is its reference. */
  | 'lead_new'
  | 'payment_claim_received'
  | 'payment_claim_confirmed'
  | 'payment_claim_rejected'
  | 'payment_reversed'
  /** Staff: a website visitor asked their adviser to call. `what` is the reference. */
  | 'lead_callback'
  /** Staff: an enquiry nobody has tried to call within the agency's time limit. `what` is the reference. */
  | 'lead_overdue'
  /** Staff: a client's membership package ends in 14 days (`what` = member code). Nothing stops. */
  | 'package_ending'
  /** Staff: a client's membership package reached its end date (`what` = member code). Nothing stops. */
  | 'package_expired'
  /** Staff: the other client's agent started a match request; this side is theirs to settle. */
  | 'match_requested'
  /** Admins: an agent asked to take a client's before-match money later; it waits for a decision. */
  | 'match_later_requested'
  /** Staff: an admin approved or declined their "take it later" (`what` = approved or declined). */
  | 'match_later_decided'
  /** Staff: the other side of a match request became ready; only this side is still waiting. */
  | 'match_side_ready'
  /** Staff: both sides of a match request were ready and the match was recorded. */
  | 'match_recorded'
  /** Staff: a client said "no, thank you" to a profile and it waits for their approval. */
  | 'pass_requested'
  /** Staff: a client asked to delete their account; it waits for their agent or an admin. `what` is the member code. */
  | 'deletion_requested'
  /** A client with a login: something staff did that they must know about (the line says what in `what`). */
  | 'client_update'
  /** Admins: staff added a new client with no login and made the biodata live at once (no review). `what` is the name of the staff member who added it. */
  | 'client_added'
  /** A member sent a private concern (an admin is told). */
  | 'concern_reported'
  /** The agency handled the member's concern (the reporter is told). */
  | 'concern_resolved'
  /** The other side of an accepted proposal asked to chat. */
  | 'chat_requested'
  /** They agreed to chat. */
  | 'chat_accepted'
  /** A new message waits (the first one not read yet). */
  | 'chat_message'
  /** Staff: a client reported a conversation. */
  | 'chat_reported'
  /** Staff: a client invited them into a conversation. */
  | 'chat_invited'
  /** A meeting of an accepted proposal was set, moved or cancelled. */
  | 'meeting_update'
  /** A meeting is coming up (the day before). */
  | 'meeting_reminder'
  /** The agency asked for a guardian and the client has to agree. */
  | 'guardian_request'
  /** The guardian gave advice on a proposal. */
  | 'guardian_advice'
  /** The client agreed to (or declined) the guardian the agency asked for. */
  | 'guardian_answer';

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  createdAt: string;
  position: string;
  /** The recipient has read it. */
  read: boolean;
  /** The connection this is about. Null for lines that are not about a connection. */
  connectionId: string | null;
  /** For a review request or its decision: what was sent (profile, edit, photo or cv). */
  what: string | null;
  /** For a decision: whether it was approved, rejected or (a document) taken back. */
  decision: 'approved' | 'rejected' | 'withdrawn' | null;
  /** For a staff account that joined: who, and as what. */
  staff: { name: string; role: string } | null;
  /** For a release: how many profiles. */
  count: number | null;
  /** For a chat line: the conversation. */
  chatId: string | null;
  /** The profile this is about for the recipient: their own, or the client they look after. */
  forProfileId: string | null;
  about: {
    profileId: string;
    memberCode: string;
    /** Null when the recipient may not see names. */
    fullName: string | null;
  } | null;
}

export interface NotificationPage {
  items: NotificationItem[];
  next: string | null;
}

/** A request waiting for review: who asked whom, and the note if there is one. */
export interface ReviewRequestRow {
  connectionId: string;
  createdAt: string;
  /** When it started waiting, which is what the reminders count from. */
  waitingSince: string;
  remindersSent: number;
  note: string | null;
  position: string;
  asker: ReviewParty;
  /** The client the request is for. */
  client: ReviewParty;
}

export interface ReviewParty {
  profileId: string;
  memberCode: string;
  fullName: string;
  age: number | null;
  professionCode: string | null;
  currentDistrictCode: string | null;
}

export interface ReviewQueuePage {
  items: ReviewRequestRow[];
  next: string | null;
  /** How many wait in all, for the badge. */
  total: number;
}

/** A connection on a client's page, for staff: who asked whom and where it stands. */
export interface StaffConnectionRow {
  connectionId: string;
  status: ConnectionStatus;
  /** From the client's side: they asked (`sent`) or the other person did (`received`). */
  direction: 'sent' | 'received';
  createdAt: string;
  respondedAt: string | null;
  /** The client has shared their contact details. */
  clientShared: boolean;
  /** The other person has shared theirs. */
  otherShared: boolean;
  /** When the connection was marked matched, if it was. */
  matchedAt: string | null;
  /** A match request is open on this proposal (16 December 2026). */
  matchRequestOpen: boolean;
  /** What the client's guardian advised about this proposal, if they did. */
  guardianAdvice: { advice: 'supportive' | 'concerned'; note: string | null; at: string } | null;
  other: {
    profileId: string;
    memberCode: string;
    fullName: string;
    age: number | null;
    professionCode: string | null;
    currentDistrictCode: string | null;
    serviceMode: 'self_service' | 'assisted';
  };
}
