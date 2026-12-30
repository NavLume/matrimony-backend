import { z } from 'zod';
import { MAX_BRANCHES } from './branch-slug.js';
import { CLICK_IDS, originSchema, type Origin } from './lead-origin.js';
import { memberCodeSchema } from './credentials.js';
import type { FollowUpState, LeadCall } from './lead-follow-up.js';
import { phoneCodeSchema } from './phone.js';
import { phoneSchema } from './phone-number.js';
import { REGISTRATION_LOCALES, type RegistrationInput } from './registration.js';
import { LEAD_STATUSES } from './showcase.js';

/**
 * Talk to an adviser (21 November 2026, Shammo Bhai's guideline, his prototype and NavLume's lead traceability brief;
 * reworked by the owner on 19 December 2026).
 *
 * - The public site shows the offices' addresses but no phone number. A visitor fills in one short form first (name,
 *   mobile number, optional email and where they heard of the agency; no office question) and the enquiry is saved.
 * - When text messages are on, the number is proved by a code before the enquiry is confirmed. While they are off
 *   (no SMS provider yet), or when the text cannot be sent, the form saves the enquiry at once, unverified, as a call
 *   request; staff confirm it on the phone.
 * - Only in the answer that saves the enquiry is the visitor given the agency's default adviser number and its website
 *   WhatsApp number (agency settings, never public), with a reference and a ticket. They then pick "talk to an
 *   adviser" or "talk on WhatsApp", and the pick is recorded on the enquiry.
 * - An adviser (agent) is still chosen for every enquiry, so someone follows it up; the visitor is not told who.
 * - The lead is saved, with where the visitor came from, before any number is shown, so every digital enquiry
 *   leaves a record even when the person later walks into an office.
 * - The visitor gets a reference (for example 7KQ3-9XAB) to say at the office; staff find the lead by it.
 * - Where they came from is written once and never changed by staff.
 * - The same number coming back finds the same open enquiry (same reference, same adviser), not a new one.
 */
const fail = (key: string) => ({ error: key });

export const LEAD_SOURCES = [
  'qr',
  'google',
  'facebook',
  'whatsapp',
  'old_site',
  'other_site',
  'direct',
] as const;
export { CLICK_IDS } from './lead-origin.js';
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const LEAD_KINDS = ['showcase', 'consultation'] as const;
/** What the visitor chose on the first screen. */
export const INTENTS = ['call', 'visit', 'whatsapp'] as const;
export type Intent = (typeof INTENTS)[number];
export const FOR_WHOM = ['self', 'child', 'relative', 'later'] as const;
export const VISIT_TIMES = ['morning', 'afternoon', 'any'] as const;
/** Where the visitor says they heard of the agency (optional; kept apart from where the browser says they came from). */
export const HEARD_FROM = [
  'facebook',
  'google',
  'youtube',
  'whatsapp',
  'friend',
  'event',
  'office',
  'other',
] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];
/**
 * Where on the site the number was left, when it was not the Talk to us form: after a free biodata download, to look
 * for a match (`biodata_maker`) or to have the biodata improved (`biodata_help`), or on a private page of matches a member of staff sent (bo/match-link.ts).
 */
export const ASKED_FROM = ['biodata_maker', 'biodata_help', 'match_link'] as const;
export type AskedFrom = (typeof ASKED_FROM)[number];
/**
 * What a visitor does once the enquiry is saved: `adviser` (picked "talk to an adviser": the number was dialled on a
 * phone or shown on a computer), `call` (pressed the number to dial it), `whatsapp` (opened WhatsApp). `callback` and
 * `visit` come from the earlier flow and are still accepted.
 */
export const ACTIONS = ['callback', 'call', 'visit', 'whatsapp', 'adviser'] as const;
export type Action = (typeof ACTIONS)[number];
/** The two options shown after the enquiry is saved; the latest one picked is kept on the enquiry. */
export const CHOSEN_OPTIONS = ['adviser', 'whatsapp'] as const;
export type ChosenOption = (typeof CHOSEN_OPTIONS)[number];
/**
 * How a new enquiry starts: the number proved by a code (it gets a ticket), a call request without a proved number,
 * or only a code asked for (the code may never be typed).
 */
export type StartMode = 'verified' | 'callback' | 'code';

/** An open enquiry with the same number found within this many days is the same enquiry. */
export const REPEAT_WINDOW_DAYS = 90;

export { originSchema, type Origin } from './lead-origin.js';

const nameSchema = z
  .string(fail('required'))
  .trim()
  .min(2, fail('required'))
  .max(80, fail('tooLong'));

/** The enquiry's details, without the code. */
const detailsShape = {
  name: nameSchema,
  phone: phoneSchema,
  /** The position of the office the visitor chose in the agency's list (0 up to the most branches), if they chose one. */
  office: z
    .number()
    .int()
    .min(0)
    .max(MAX_BRANCHES - 1)
    .optional(),
  /** The showcase card they were looking at, if they came from one. */
  ref: z.uuid(fail('invalid')).optional(),
  intent: z.enum(INTENTS, fail('invalidOption')).default('call'),
  origin: originSchema,
  heardFrom: z.enum(HEARD_FROM, fail('invalidOption')).optional(),
  /**
   * The country the visitor lives in (ISO 3166 two letters). Bangladesh proves the mobile number by a text-message code;
   * anywhere else proves the email by a code (no text is sent abroad), so the email is then required.
   */
  country: z
    .string(fail('invalid'))
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, fail('invalid'))
    .default('BD'),
  /** A WhatsApp number an adviser may use, mostly for visitors abroad (optional, not proved). */
  whatsapp: z
    .string(fail('invalid'))
    .trim()
    .max(40, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .pipe(phoneSchema.optional())
    .optional(),
  /** An email address the visitor may leave beside the number (optional; an empty box is no address). */
  email: z
    .string(fail('invalid'))
    .trim()
    .toLowerCase()
    .max(254, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .pipe(z.email(fail('invalid')).optional())
    .optional(),
};

/**
 * Asking for a code. With the visitor's name (the site sends it) the enquiry is saved at once, before the code is
 * typed, so a visitor who never types it is still a lead. Without a name only the code is sent.
 */
export const consultationCodeSchema = z
  .object({
    ...detailsShape,
    name: nameSchema.optional(),
    locale: z.enum(REGISTRATION_LOCALES, fail('invalidOption')),
  })
  .strict();
export type ConsultationCodeInput = z.output<typeof consultationCodeSchema>;

export const consultationInputSchema = z
  .object({ ...detailsShape, code: phoneCodeSchema })
  .strict();
export type ConsultationInput = z.output<typeof consultationInputSchema>;

/** The code never arrived: the same details without a code, kept as an unverified call request. */
export const unverifiedInputSchema = z
  .object({ ...detailsShape, askedFrom: z.enum(ASKED_FROM, fail('invalidOption')).optional() })
  .strict();
export type UnverifiedInput = z.output<typeof unverifiedInputSchema>;

/** The place step's country (profile codes) as two letters, for the enquiry a registration leaves. */
const ISO_OF: Record<string, string> = {
  bangladesh: 'BD',
  united_states: 'US',
  united_kingdom: 'GB',
  canada: 'CA',
  australia: 'AU',
  saudi_arabia: 'SA',
  united_arab_emirates: 'AE',
  qatar: 'QA',
  kuwait: 'KW',
  oman: 'OM',
  malaysia: 'MY',
  singapore: 'SG',
  japan: 'JP',
  italy: 'IT',
  germany: 'DE',
  france: 'FR',
};

/** The dialling codes of the same countries, longest first where one begins another. */
const DIAL_OF: readonly (readonly [string, string])[] = [
  ['+966', 'SA'],
  ['+971', 'AE'],
  ['+974', 'QA'],
  ['+965', 'KW'],
  ['+968', 'OM'],
  ['+60', 'MY'],
  ['+65', 'SG'],
  ['+44', 'GB'],
  ['+61', 'AU'],
  ['+81', 'JP'],
  ['+39', 'IT'],
  ['+49', 'DE'],
  ['+33', 'FR'],
  ['+1', 'US'],
];

/**
 * The enquiry a registration by email leaves (Shammo Bhai, 28 November 2026): the person registering (their own name,
 * not the profile's when it is for a son or daughter), the mobile number and the email, as a call request. Null when the
 * form carried no number (an older app), since an enquiry is kept by its number.
 */
export function leadFromRegistration(input: RegistrationInput): UnverifiedInput | null {
  const phone = input.details?.phone;
  if (!phone) return null;
  // The short form does not ask the country: then a foreign number's own country is read from the number.
  const lives = input.details?.countryCode ?? '';
  const country = phone.startsWith('+880')
    ? 'BD'
    : (ISO_OF[lives] ??
      (/^[A-Z]{2}$/.test(lives)
        ? lives
        : (DIAL_OF.find(([code]) => phone.startsWith(code))?.[1] ?? 'BD')));
  return {
    name: input.displayName.slice(0, 80),
    phone,
    intent: 'call',
    origin: input.origin,
    country,
    email: input.email,
  };
}

/** What a verified visitor does next, with the ticket their browser holds. */
export const consultationActionSchema = z
  .object({
    ticket: z.string(fail('invalid')).regex(/^[A-Za-z0-9_-]{32,64}$/, fail('invalid')),
    action: z.enum(ACTIONS, fail('invalidOption')),
    forWhom: z.enum(FOR_WHOM, fail('invalidOption')).optional(),
    /** For a visit request: the part of the day that suits them. */
    visitTime: z.enum(VISIT_TIMES, fail('invalidOption')).optional(),
  })
  .strict();
export type ConsultationAction = z.output<typeof consultationActionSchema>;

export const referenceSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/, fail('invalid'));

/** No 0, O, 1, I or L, so a reference read over the phone cannot be misheard as another. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** A new reference from random bytes (at least 8). */
export function referenceFrom(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
    if (i === 3) out += '-';
  }
  return out;
}

/** A reference typed by staff ("abcd efgh", "ABCD-EFGH") in its stored form, or null when it cannot be one. */
export function typedReference(input: string): string | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== 8 || [...compact].some((char) => !ALPHABET.includes(char))) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/** The host of a referrer address, lower case, without "www."; null when it is not a web address. */
export function referrerHost(referrer: string | undefined): string | null {
  if (!referrer) return null;
  try {
    const url = new URL(referrer);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return (
      url.hostname
        .toLowerCase()
        .replace(/^www\./, '')
        .slice(0, 200) || null
    );
  } catch {
    return null;
  }
}

const GOOGLE = /(^|\.)google\.[a-z.]+$/;
const FACEBOOK = /(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com|instagram\.com)$/;

/** A host the admin typed (a bare domain or a full address), as referrerHost would read it; null when not a host. */
export function normaliseHost(value: string): string | null {
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  const host = referrerHost(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
  return host && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/** Whether `host` is one of `hosts` or a subdomain of one. */
const within = (host: string, hosts: readonly string[]) =>
  hosts.some((own) => host === own || host.endsWith(`.${own}`));

/**
 * Where a visitor came from, read in this order:
 * 1. their campaign tags (a QR code carries utm_source=qr or ?src=qr-..., the old site's buttons utm_source=old_site,
 *    a link shared on WhatsApp utm_source=whatsapp; staff make these on the Links page, bo/campaign-link.ts);
 * 2. an ad network's own click id (fbclid, gclid), which survives a link someone forgot to tag;
 * 3. the referring site: Google, Facebook, the agency's old website (`oldSiteHosts`, set by the admin) or another.
 * `ownHost` is the agency's own site, so moving between its pages is not counted as a referral.
 */
export function sourceOf(
  origin: Origin | undefined,
  ownHost: string | null,
  oldSiteHosts: readonly string[] = [],
): LeadSource {
  const tag = `${origin?.utmSource ?? ''} ${origin?.utmMedium ?? ''}`.toLowerCase();
  if (/\bqr\b|qr[-_ ]?code/.test(tag)) return 'qr';
  if (/\bold[-_ ]?site\b/.test(tag)) return 'old_site';
  if (/\b(whatsapp|wa)\b/.test(tag)) return 'whatsapp';
  if (/\b(facebook|fb|instagram|ig|messenger|meta)\b/.test(tag)) return 'facebook';
  if (/\bgoogle\b/.test(tag)) return 'google';
  if (origin?.clickId) return origin.clickId;
  const host = referrerHost(origin?.referrer);
  if (host && host !== ownHost) {
    if (within(host, oldSiteHosts)) return 'old_site';
    if (GOOGLE.test(host)) return 'google';
    if (FACEBOOK.test(host)) return 'facebook';
    return 'other_site';
  }
  if (tag.trim()) return 'other_site';
  return 'direct';
}

/** The landing page without its query or fragment (a query can carry personal data). */
export function cleanPath(path: string | undefined): string | null {
  if (!path || !path.startsWith('/')) return null;
  return path.split(/[?#]/)[0]!.slice(0, 300) || null;
}

/**
 * What the visitor sees once their enquiry is saved (proved by a code, or unverified while codes are off). No staff
 * member's name or number: only the agency's own two numbers from its settings.
 */
export interface ConsultationResult {
  reference: string;
  /** The agency's default adviser number (E.164); null when the admin has not set one. */
  adviserPhone: string | null;
  /** The agency's website WhatsApp number (E.164); null when the admin has not set one. */
  whatsappPhone: string | null;
  /** The secret the browser keeps for the next step. Shown once. */
  ticket: string;
  /** The number was proved by a code in this request (false: saved unverified, staff confirm it on the phone). */
  verified: boolean;
  /** They had proved this number before: the same enquiry. Always false for an unverified save, so it reveals nothing. */
  returning: boolean;
  callbackRequested: boolean;
  visitRequested: boolean;
}

/** The answer to the form: a code was sent (codes are on), or the enquiry was saved at once (codes are off). */
export type CodeOutcome =
  | { status: 'code_sent'; resendAfter?: number; expiresIn?: number }
  | ({ status: 'saved' } & ConsultationResult);

// ---- staff ------------------------------------------------------------------------------------------

export const staffLeadQuerySchema = z
  .object({
    status: z.enum(LEAD_STATUSES, fail('invalidOption')).optional(),
    source: z.enum(LEAD_SOURCES, fail('invalidOption')).optional(),
    q: z.string().trim().max(80).optional(),
    /** The campaign name of a staff-made link (utm_campaign): the enquiries it brought. */
    campaign: z.string().trim().max(100).optional(),
  })
  .strict();
export type StaffLeadQuery = z.output<typeof staffLeadQuerySchema>;

export const staffLeadUpdateSchema = z
  .object({
    status: z.enum(LEAD_STATUSES, fail('invalidOption')),
    note: z
      .string(fail('invalid'))
      .trim()
      .max(500, fail('tooLong'))
      .transform((value) => (value === '' ? undefined : value))
      .optional(),
  })
  .strict();

export const leadAssignSchema = z.object({ agentId: z.uuid(fail('invalid')) }).strict();

/**
 * At the office, before a new client is added: find the website enquiry they made, by its reference (with or without
 * the dash) or by the full mobile number. Exact matches only, so it cannot be used to browse other people's enquiries.
 */
export const leadLookupQuerySchema = z
  .object({ q: z.string(fail('invalid')).trim().min(4, fail('tooShort')).max(40, fail('tooLong')) })
  .strict();

/** What the office needs to recognise an enquiry and join the new client to it. */
export interface LeadMatch {
  id: string;
  reference: string | null;
  name: string;
  phone: string;
  createdAt: string;
  source: LeadSource | null;
  campaign: string | null;
  adviser: string | null;
  /** Already joined to a client (then it is shown, not offered). */
  clientCode: string | null;
}

/** Staff link an enquiry to a client by member code (when the client registered with another number). */
export const leadLinkSchema = z.object({ memberCode: memberCodeSchema }).strict();

/** One enquiry as staff read it. */
export interface StaffLead {
  id: string;
  kind: (typeof LEAD_KINDS)[number];
  reference: string | null;
  name: string;
  phone: string;
  /** The email address the visitor left, if any. */
  email: string | null;
  /** When the email was proved by a code (visitors abroad); null otherwise. */
  emailVerifiedAt: string | null;
  /** The country the visitor chose (two letters); null for enquiries made before the choice existed. */
  country: string | null;
  /** A WhatsApp number the visitor left, not proved. */
  whatsapp: string | null;
  status: (typeof LEAD_STATUSES)[number];
  note: string | null;
  createdAt: string;
  lastVerifiedAt: string | null;
  visits: number;
  office: string | null;
  intent: Intent | null;
  forWhom: (typeof FOR_WHOM)[number] | null;
  /** What the visitor said about where they heard of the agency. */
  heardFrom: HeardFrom | null;
  /** Where on the site the number was left, when it was not the Talk to us form. */
  askedFrom: AskedFrom | null;
  /** When the number was first proved; null for an unverified call request or a code never typed. */
  verifiedAt: string | null;
  /** When a code was last asked for. With no verifiedAt and no callbackRequestedAt: a code never typed. */
  codeSentAt: string | null;
  /** When the person filled in the registration form with this number (an email link was sent), if they did. */
  registrationStartedAt: string | null;
  callbackRequestedAt: string | null;
  callClickedAt: string | null;
  visitRequestedAt: string | null;
  visitTime: (typeof VISIT_TIMES)[number] | null;
  whatsappOpenedAt: string | null;
  /** Which option the visitor picked after saving the enquiry (the latest one), and when. */
  chosenOption: ChosenOption | null;
  optionChosenAt: string | null;
  adviser: { id: string; name: string } | null;
  handledBy: string | null;
  handledAt: string | null;
  origin: {
    source: LeadSource | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmContent: string | null;
    referrerHost: string | null;
    landingPath: string | null;
    firstSeenAt: string | null;
    clickId: (typeof CLICK_IDS)[number] | null;
  };
  /** The showcase card they asked about. */
  about: { profileId: string; memberCode: string } | null;
  /**
   * The client this enquiry became: found by its mobile number (`auto`) or chosen by staff by member code (`staff`).
   * `createdAt` is the profile's own creation, so the order of enquiry and client can be shown.
   */
  client: {
    profileId: string;
    memberCode: string;
    name: string | null;
    createdAt: string;
    linkedAt: string;
    method: 'auto' | 'staff';
    linkedBy: string | null;
  } | null;
  /** Not linked yet: how many clients have this number (2 or more: staff choose, nothing is linked automatically). */
  phoneMatches: number;
  /** The first call written down, or the first move away from "new". */
  firstContactAt: string | null;
  /** Against the agency's time limit for the first call (office hours). */
  followUp: { state: FollowUpState; dueAt: string | null };
  /** The calls written down, newest first (at most 20). */
  calls: LeadCall[];
}
