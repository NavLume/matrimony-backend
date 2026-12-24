import { z } from 'zod';
import type {
  AssignmentRecord,
  ClientListItem,
  ClientMeta,
  StaffMember,
} from '../../../bo/client.js';
import { clientStep, type ClientStep } from '../../../bo/client-step.js';
import { clientListRow, clientMetaRow, clientStepRow, staffRow } from '../../entity/client.js';

/** Where a client stands, from the facts read with them. */
export function mapClientStep(row: z.infer<typeof clientStepRow>): ClientStep {
  return clientStep({
    status: row.status,
    assisted: row.assisted,
    verified: row.verified,
    override: row.override,
    verificationPending: row.verification_pending,
    beforeMatch: row.before_match,
    afterMatch: row.after_match,
    paidBefore: row.paid_before,
    paidAfter: row.paid_after,
    claimPending: row.claim_pending,
    askOpen: row.ask_open,
    hasReleased: row.has_released,
    proposalInReview: row.proposal_in_review,
    answerWaiting: row.answer_waiting,
    hasConnection: row.has_connection,
    meetingUpcoming: row.meeting_upcoming,
    meetingOverdue: row.meeting_overdue,
    meetingDone: row.meeting_done,
  });
}

export function mapClientItem(value: unknown): ClientListItem {
  const row = clientListRow.parse(value);
  return {
    id: row.id,
    memberCode: row.member_code,
    fullName: row.full_name,
    status: row.status,
    serviceMode: row.service_mode,
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
    position: row.position,
    assignedAgent:
      row.assigned_agent_id && row.agent_name
        ? { id: row.assigned_agent_id, displayName: row.agent_name }
        : null,
    districtCode: row.current_district_code,
    hasPendingReview: row.has_pending_review,
    verified: row.verified,
    step: mapClientStep(row),
  };
}

export function mapClientMeta(value: unknown): Omit<ClientMeta, 'step'> {
  const row = clientMetaRow.parse(value);
  return {
    serviceMode: row.service_mode,
    assignedAgent:
      row.assigned_agent_id && row.agent_name
        ? { id: row.assigned_agent_id, displayName: row.agent_name }
        : null,
    owner:
      row.owner_account_id && row.owner_name
        ? { id: row.owner_account_id, displayName: row.owner_name }
        : null,
  };
}

export function mapStaff(value: unknown): StaffMember {
  const row = staffRow.parse(value);
  return {
    id: row.id,
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    status: row.status,
    clientCount: row.client_count,
    branch: row.branch_slug ?? null,
    phone: row.work_phone ?? null,
  };
}

const assignmentRow = z.object({
  id: z.uuid(),
  created_at: z.date(),
  from_id: z.uuid().nullable(),
  from_name: z.string().nullable(),
  to_id: z.uuid().nullable(),
  to_name: z.string().nullable(),
  by_id: z.uuid().nullable(),
  by_name: z.string().nullable(),
  reason: z.enum(['assigned', 'handed_over', 'earlier', 'automatic']),
});

export function mapAssignment(value: unknown): AssignmentRecord {
  const row = assignmentRow.parse(value);
  const ref = (id: string | null, name: string | null) =>
    id && name ? { id, displayName: name } : null;
  return {
    id: row.id,
    at: row.created_at.toISOString(),
    from: ref(row.from_id, row.from_name),
    to: ref(row.to_id, row.to_name),
    by: ref(row.by_id, row.by_name),
    reason: row.reason,
  };
}
