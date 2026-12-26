import { z } from 'zod';

/**
 * Identity verification (17 October 2026). A client, or the agent of an assisted client, sends one
 * identity document. Staff who look after the client compare it with the profile and approve or
 * reject it. An approved profile carries a "Verified" mark other members can see.
 *
 * - The document is private: only staff who look after the client can open it, and it is deleted
 *   from storage as soon as the request is decided. The platform keeps the fact, not the document.
 * - One request waits at a time. A rejected one can be sent again with a better file.
 * - Staff may send the number of an NID or a birth certificate instead of a file (owner, 26 December 2026). Only the
 *   agency reads it; it is kept once approved.
 * - Nobody decides their own submission, except an admin (the rule used for reviews).
 * - An admin can take the mark away again (the event log records who did it).
 */
const fail = (key: string) => ({ error: key });

export const DOCUMENT_TYPES = ['nid', 'passport', 'birth_certificate', 'driving_license'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const documentTypeSchema = z.enum(DOCUMENT_TYPES, fail('invalidOption'));
/**
 * What a member may send for themselves: the NID only (owner, 17 December 2026). The other types stay
 * for staff, who send one for a client who has no NID; sending it is the agent's or admin's waiver.
 */
export const MEMBER_DOCUMENT_TYPES: readonly DocumentType[] = ['nid'];
/**
 * Documents that may be added beside the main one while a request waits (owner, 21 December 2026): the NID
 * stays required, and a passport, birth certificate and driving licence may come with it, each once.
 */
export const EXTRA_DOCUMENT_TYPES = ['passport', 'birth_certificate', 'driving_license'] as const;
export type ExtraDocumentType = (typeof EXTRA_DOCUMENT_TYPES)[number];
export const extraDocumentTypeSchema = z.enum(EXTRA_DOCUMENT_TYPES, fail('invalidOption'));

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_TYPES_MIME = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type DocumentMime = (typeof DOCUMENT_TYPES_MIME)[number];
export const DOCUMENT_EXTENSION: Record<DocumentMime, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

/** Documents staff may record by their number alone, with no file. */
export const NUMBER_DOCUMENT_TYPES = ['nid', 'birth_certificate'] as const;
/** Digits as typed: Bengali or Latin, with spaces or hyphens between them. */
const digitsOf = (value: string) =>
  value.replace(/[০-৯]/g, (digit) => String(digit.charCodeAt(0) - 0x09e6)).replace(/[\s-]/g, '');
/** An NID number has 10, 13 or 17 digits. Birth certificates have 17, and older ones differ, so 10 to 20 pass. */
export const documentNumberInputSchema = z
  .object({
    docType: z.enum(NUMBER_DOCUMENT_TYPES, fail('invalidOption')),
    number: z.string(fail('required')).max(40, fail('tooLong')).transform(digitsOf),
  })
  .strict()
  .refine(
    ({ docType, number }) =>
      docType === 'nid' ? /^(\d{10}|\d{13}|\d{17})$/.test(number) : /^\d{10,20}$/.test(number),
    { path: ['number'], error: 'invalid' },
  );
export type DocumentNumberInput = z.output<typeof documentNumberInputSchema>;

const note = (min: number) =>
  z.string(fail('required')).trim().min(min, fail('tooShort')).max(300, fail('tooLong'));

/**
 * What a staff member checked. `identity` (name and date of birth against the document) is always part of an
 * approval; the others are added when they were really checked.
 */
export const VERIFICATION_CHECKS = ['identity', 'photo', 'marital_status'] as const;
export type VerificationCheck = (typeof VERIFICATION_CHECKS)[number];
export const OPTIONAL_CHECKS = ['photo', 'marital_status'] as const;
const optionalChecks = z
  .array(z.enum(OPTIONAL_CHECKS, fail('invalidOption')))
  .max(2, fail('tooLong'));

/** Approving needs no words, only the optional checks that were made; rejecting needs a reason the person can act on. */
export const approveInputSchema = z.object({ checks: optionalChecks.default([]) }).strict();
export type ApproveInput = z.output<typeof approveInputSchema>;
/** The optional checks of an already verified profile, as they should be now. */
export const checksInputSchema = z.object({ checks: optionalChecks }).strict();
export const rejectInputSchema = z.object({ note: note(3) }).strict();

export type VerificationStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export interface VerificationRequest {
  id: string;
  docType: DocumentType;
  status: VerificationStatus;
  submittedAt: string;
  decidedAt: string | null;
  /** The reason given when it was rejected. */
  note: string | null;
  /** The document can still be opened (only while the request waits). */
  hasFile: boolean;
  /** The number staff recorded instead of a file. Staff only: always null for the member. */
  documentNumber: string | null;
  /** Other documents sent with it, oldest first; their files go with the main one. */
  extras: VerificationExtra[];
}

export interface VerificationExtra {
  docType: ExtraDocumentType;
  submittedAt: string;
  hasFile: boolean;
}

/** Where a profile stands: whether it carries the mark, and the latest request. */
export interface VerificationState {
  /** The mark and what stands behind it: the checks made (always includes `identity`). */
  verified: { at: string; checks: VerificationCheck[] } | null;
  request: VerificationRequest | null;
}

/** One request waiting for a decision, as the staff list shows it. */
export interface VerificationWaiting {
  id: string;
  profile: { id: string; memberCode: string; fullName: string };
  docType: DocumentType;
  submittedAt: string;
  submittedBy: string;
}
