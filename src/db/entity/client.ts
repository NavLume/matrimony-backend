import { z } from 'zod';

/** What `clientStep` reads, for every client of a page or of the agency. */
export const clientStepRow = z.object({
  status: z.string(),
  assisted: z.boolean(),
  verified: z.boolean(),
  override: z.boolean(),
  verification_pending: z.boolean(),
  before_match: z.coerce.number().nullable(),
  after_match: z.coerce.number().nullable(),
  paid_before: z.coerce.number(),
  paid_after: z.coerce.number(),
  claim_pending: z.boolean(),
  ask_open: z.boolean(),
  has_released: z.boolean(),
  proposal_in_review: z.boolean(),
  answer_waiting: z.boolean(),
  has_connection: z.boolean(),
  meeting_upcoming: z.boolean(),
  meeting_overdue: z.boolean(),
  meeting_done: z.boolean(),
});

export const clientListRow = clientStepRow.extend({
  id: z.uuid(),
  member_code: z.string(),
  full_name: z.string(),
  service_mode: z.enum(['self_service', 'assisted']),
  version: z.number().int(),
  updated_at: z.date(),
  position: z.string(),
  assigned_agent_id: z.uuid().nullable(),
  agent_name: z.string().nullable(),
  current_district_code: z.string().nullable(),
  has_pending_review: z.boolean(),
});

export const clientMetaRow = z.object({
  service_mode: z.enum(['self_service', 'assisted']),
  assigned_agent_id: z.uuid().nullable(),
  agent_name: z.string().nullable(),
  owner_account_id: z.uuid().nullable(),
  owner_name: z.string().nullable(),
});

export const staffRow = z.object({
  id: z.uuid(),
  display_name: z.string(),
  email: z.string().nullable(),
  role: z.enum(['admin', 'agent']),
  status: z.enum(['invited', 'active', 'disabled']),
  client_count: z.number().int().nonnegative(),
  branch_slug: z.string().nullable().optional(),
  work_phone: z.string().nullable().optional(),
});
