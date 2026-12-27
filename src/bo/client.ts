import { CLIENT_STEPS, STEP_ACTIONS, type ClientStep } from './client-step.js';
import { z } from 'zod';
import { profileInputSchema } from './profile.js';
import { DEFAULT_PAGE, MAX_PAGE } from './review.js';

/**
 * Staff managing the profiles of the clients they look after: an assisted client (who has no
 * login, so the agency keeps their profile) and, for status and assignment only, a member who
 * runs their own. Validation messages are stable keys, as for the profile.
 */
const fail = (key: string) => ({ error: key });

export const SERVICE_MODES = ['self_service', 'assisted'] as const;
export const LIVE_STATUSES = ['active', 'paused', 'matched', 'closed'] as const;
export const ALL_STATUSES = [
  'draft',
  'pending_review',
  'rejected',
  'active',
  'paused',
  'matched',
  'closed',
] as const;

export const MAX_SEARCH = 100;

export const clientListQuerySchema = z
  .object({
    status: z.enum(ALL_STATUSES, fail('invalidOption')).optional(),
    serviceMode: z.enum(SERVICE_MODES, fail('invalidOption')).optional(),
    /** Admin only: an agent's id, or `none` for clients nobody looks after yet. */
    assignedTo: z.union([z.literal('none'), z.uuid(fail('invalid'))]).optional(),
    /** Part of a name or of a member code. */
    q: z.string(fail('invalid')).trim().max(MAX_SEARCH, fail('tooLong')).optional(),
    limit: z.coerce
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(1, fail('outOfRange'))
      .max(MAX_PAGE, fail('outOfRange'))
      .default(DEFAULT_PAGE),
    after: z.string().max(300, fail('tooLong')).optional(),
    /** Only clients at this step (`bo/client-step.ts`). */
    step: z.enum(CLIENT_STEPS, fail('invalidOption')).optional(),
    /** Only clients whose next move is this side's: `you` (the staff) or `client` (13 December 2026). */
    owner: z.enum(['you', 'client'], fail('invalidOption')).optional(),
    /** Only clients whose next move is exactly this one (27 December 2026: a dashboard line opens just its people). */
    action: z.enum(STEP_ACTIONS, fail('invalidOption')).optional(),
  })
  .strict();
export type ClientListQuery = z.output<typeof clientListQuerySchema>;

/** The whole content of a new client, and optionally who looks after them (admins only). */
export const clientInputSchema = (now: Date = new Date()) =>
  profileInputSchema(now).extend({ assignedAgentId: z.uuid(fail('invalid')).nullish() });
export type ClientInput = z.output<ReturnType<typeof clientInputSchema>>;

export const statusChangeSchema = z
  .object({
    status: z.enum(LIVE_STATUSES, fail('invalidOption')),
    version: z.number(fail('invalid')).int(fail('invalid')).positive(fail('invalid')),
  })
  .strict();

export const assignmentSchema = z.object({ agentId: z.uuid(fail('invalid')).nullable() }).strict();

export interface StaffRef {
  id: string;
  displayName: string;
}

export interface ClientListItem {
  id: string;
  /** Where this client sits in the list, to the microsecond. Used only to build the next page's cursor. */
  position: string;
  memberCode: string;
  fullName: string;
  status: string;
  serviceMode: 'self_service' | 'assisted';
  version: number;
  updatedAt: string;
  assignedAgent: StaffRef | null;
  districtCode: string | null;
  /** A request is waiting for review on this profile. */
  hasPendingReview: boolean;
  /** The profile carries the Verified mark. */
  verified: boolean;
  /** Where the client stands and whose move it is (`bo/client-step.ts`). */
  step: ClientStep;
}

export interface ClientPage {
  items: ClientListItem[];
  next: string | null;
}

export interface StaffMember extends StaffRef {
  email: string | null;
  role: 'admin' | 'agent';
  status: 'invited' | 'active' | 'disabled';
  /** How many clients are assigned to this person now. */
  clientCount: number;
  /** The office (branch slug) this person works at; null when not set. A client's office is their agent's. */
  branch: string | null;
  /** The work number a client of theirs sees in the Call sheet (E.164); null when not set. */
  phone: string | null;
}

/** One change of who looks after a client. */
export interface AssignmentRecord {
  id: string;
  at: string;
  from: StaffRef | null;
  to: StaffRef | null;
  /** Who made the change. Null for the history kept from before it was recorded. */
  by: StaffRef | null;
  reason: 'assigned' | 'handed_over' | 'earlier' | 'automatic';
}

export const staffStatusSchema = z
  .object({ status: z.enum(['active', 'disabled'], fail('invalidOption')) })
  .strict();

/** The office a staff member works at: a branch slug, or null for none. */
export const staffBranchSchema = z
  .object({
    branch: z
      .string(fail('invalid'))
      .trim()
      .min(1, fail('invalid'))
      .max(60, fail('tooLong'))
      .nullable(),
  })
  .strict();

/** A staff member's work number, as typed (normalised to E.164 by the service), or null to clear it. */
export const staffPhoneSchema = z
  .object({ phone: z.string(fail('invalid')).trim().max(40, fail('tooLong')).nullable() })
  .strict();

export const handOverSchema = z.object({ toAgentId: z.uuid(fail('invalid')).nullable() }).strict();

/** Who a profile belongs to, for the page that shows it. */
export interface ClientMeta {
  serviceMode: 'self_service' | 'assisted';
  assignedAgent: StaffRef | null;
  /** The member who runs a self-service profile. Null for an assisted client. */
  owner: StaffRef | null;
  /** Where the client stands and whose move it is. */
  step: ClientStep;
}
