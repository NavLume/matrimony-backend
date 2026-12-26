import { z } from 'zod';
import { RELATIVE_RELATIONS } from '../../bo/dictionaries.js';
import { SIBLING_KINDS, SIBLING_MARITAL, SIBLING_SENIORITY } from '../../bo/profile.js';
import { PROFILE_STATUSES } from '../../bo/profile-state.js';
import {
  CONTACT_COLUMNS,
  PREFERENCE_COLUMNS,
  PROFILE_COLUMNS,
  type ColumnSpec,
} from '../raw/query/profile-columns.js';

/**
 * One brother or sister, as stored. The database gives an object's keys back in an order of its own; reading them
 * through this list puts them in the order the application writes, so equal content compares equal.
 */
const siblingRow = z.object({
  name: z.string().nullable(),
  kind: z.enum(SIBLING_KINDS).nullable(),
  occupation: z.string().nullable(),
  maritalStatus: z.enum(SIBLING_MARITAL).nullable(),
  // Newer than the rows saved on 25 December 2026.
  seniority: z.enum(SIBLING_SENIORITY).nullable().default(null),
  education: z.string().nullable().default(null),
});

/** One relative, read in the written order for the same reason. */
const relativeRow = z.object({
  relation: z.enum(RELATIVE_RELATIONS).nullable(),
  name: z.string().nullable(),
  occupation: z.string().nullable(),
  deceased: z.boolean(),
  count: z.number().int().nullable(),
});

/** One exam or degree, and one earlier job, read in the written order for the same reason. */
const educationRow = z.object({
  degree: z.string().nullable(),
  institution: z.string().nullable(),
  subject: z.string().nullable(),
  year: z.string().nullable(),
  result: z.string().nullable(),
});
const jobRow = z.object({
  title: z.string().nullable(),
  employer: z.string().nullable(),
  years: z.string().nullable(),
});

/** A validator for one table's rows, generated from its column list. */
function columns(specs: readonly ColumnSpec[]) {
  const shape: Record<string, z.ZodType> = {};
  for (const spec of specs) {
    const base =
      spec.kind === 'int'
        ? z.number().int()
        : spec.kind === 'list'
          ? z.array(z.string())
          : spec.kind === 'siblings'
            ? z.array(siblingRow)
            : spec.kind === 'relatives'
              ? z.array(relativeRow)
              : spec.kind === 'education'
                ? z.array(educationRow)
                : spec.kind === 'jobs'
                  ? z.array(jobRow)
                  : z.string();
    shape[spec.column] = spec.required ? base : base.nullable();
  }
  return shape;
}

export const profileRow = z.object({
  id: z.uuid(),
  member_code: z.string(),
  status: z.enum(PROFILE_STATUSES),
  version: z.number().int().positive(),
  service_mode: z.enum(['self_service', 'assisted']),
  owner_account_id: z.uuid().nullable(),
  assigned_agent_id: z.uuid().nullable(),
  current_division_code: z.string().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
  ...columns(PROFILE_COLUMNS),
});
export const contactRow = z.object(columns(CONTACT_COLUMNS));
export const preferencesRow = z.object(columns(PREFERENCE_COLUMNS));

export const reviewRow = z.object({
  id: z.uuid(),
  kind: z.enum(['initial_submission', 'field_update']),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  base_profile_version: z.number().int().nullable(),
  proposed_changes: z.record(z.string(), z.unknown()).nullable(),
  reviewer_notes: z.string().nullable(),
  reviewed_at: z.date().nullable(),
  created_at: z.date(),
});
