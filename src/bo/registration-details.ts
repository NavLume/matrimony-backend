import { z } from 'zod';
import {
  isCountryCode,
  DEGREES,
  DISTRICTS,
  GENDERS,
  MANAGED_FOR,
  MARITAL_STATUSES,
  OCCUPATIONS,
  PROFESSIONS,
  RELIGIONS,
} from './dictionaries.js';
import { phoneSchema } from './phone-number.js';
import {
  dateOfBirthProblem,
  OCCUPATION_DETAIL_MAX,
  profileInputSchema,
  type ProfileInput,
} from './profile.js';

/**
 * The few things asked while registering, so the new member's profile starts as a filled-in draft
 * and the agency knows who they are talking to. They are the same fields as My Profile, with the
 * same codes; nothing is stored until the account exists. Validation messages are stable keys, as
 * elsewhere, so the frontend can translate them.
 *
 * Two forms send them (owner, 26 December 2026): the short one gives only who the profile is for and the number, and the
 * rest is asked in My Profile; the four-step one gives everything. So the answers after `managedFor` come all together or
 * not at all: once one of them is there, each missing one is `required`.
 */
const fail = (key: string) => ({ error: key });
const choice = <T extends string>(values: readonly T[]) => z.enum(values, fail('invalidOption'));

const detailsShape = {
  /**
   * An email the member may give when they register with a Bangladeshi mobile number (optional there; proved by the
   * text-message code instead). Kept on the profile's contact, unverified; the member can add it to the account later
   * with an emailed code. Empty means none.
   */
  email: z
    .string(fail('invalid'))
    .trim()
    .toLowerCase()
    .max(254, fail('tooLong'))
    .transform((value) => (value === '' ? undefined : value))
    .pipe(z.email(fail('invalid')).optional())
    .optional(),
  /** Who the profile is for: the member, a child, a sibling, a relative or someone else. */
  managedFor: choice(MANAGED_FOR),
  fullName: z
    .string(fail('required'))
    .trim()
    .min(1, fail('required'))
    .max(100, fail('tooLong'))
    .optional(),
  /** Checked against the age limits when the draft is made (see detailsToProfileInput). */
  dateOfBirth: z.string(fail('required')).trim().min(1, fail('required')).optional(),
  gender: choice(GENDERS).optional(),
  maritalStatus: choice(MARITAL_STATUSES).optional(),
  religionCode: choice(RELIGIONS).optional(),
  countryCode: z
    .string(fail('invalidOption'))
    .refine(isCountryCode, fail('invalidOption'))
    .optional(),
  /** Asked only for Bangladesh. */
  districtCode: choice(DISTRICTS).optional(),
  /**
   * The home district in Bangladesh of someone living abroad (optional). Saved as the profile's
   * district of origin; ignored for someone living in Bangladesh.
   */
  originDistrictCode: choice(DISTRICTS).optional(),
  highestDegreeCode: choice(DEGREES).optional(),
  /** The kind of work: salaried, business, student and so on. */
  occupationCode: choice(OCCUPATIONS).optional(),
  /** What exactly the person does: required when the type of work is "other", ignored otherwise. */
  occupationDetail: z
    .string(fail('invalid'))
    .trim()
    .max(OCCUPATION_DETAIL_MAX, fail('tooLong'))
    .optional(),
  /** What the person does, when they work. */
  professionCode: choice(PROFESSIONS).optional(),
};

/** What the four-step form always asks after who the profile is for. */
const FULL_ANSWERS = [
  'fullName',
  'dateOfBirth',
  'gender',
  'maritalStatus',
  'religionCode',
  'countryCode',
  'highestDegreeCode',
  'occupationCode',
] as const;
const FULL_EXTRAS = [
  'districtCode',
  'originDistrictCode',
  'occupationDetail',
  'professionCode',
] as const;

type Answers = Partial<
  Record<(typeof FULL_ANSWERS)[number] | (typeof FULL_EXTRAS)[number], string>
>;

const checkDetails = (value: Answers, ctx: z.RefinementCtx) => {
  // The short form: nothing more was asked, so nothing more is checked.
  if (![...FULL_ANSWERS, ...FULL_EXTRAS].some((key) => value[key] !== undefined)) return;
  for (const key of FULL_ANSWERS)
    if (value[key] === undefined)
      ctx.addIssue({ code: 'custom', message: 'required', path: [key] });
  if (value.occupationCode === 'other' && !value.occupationDetail)
    ctx.addIssue({ code: 'custom', message: 'required', path: ['occupationDetail'] });
  // Bangladesh's legal minimum marriage age: 21 for a groom, 18 for a bride.
  if (value.dateOfBirth !== undefined) {
    const problem = dateOfBirthProblem(value.dateOfBirth, value.gender ?? null, new Date());
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['dateOfBirth'] });
  }
  if (value.countryCode === 'bangladesh' && !value.districtCode)
    ctx.addIssue({ code: 'custom', message: 'required', path: ['districtCode'] });
};

/** Without the number: the phone path already has it, proved by a code. */
export const registrationDetailsBaseSchema = z
  .object(detailsShape)
  .strict()
  .superRefine(checkDetails);
export type RegistrationDetailsBase = z.output<typeof registrationDetailsBaseSchema>;

/** The mobile number the agency will call. Checked for its shape, never by a text message. */
export const registrationDetailsSchema = z
  .object({ ...detailsShape, phone: phoneSchema })
  .strict()
  .superRefine(checkDetails);
export type RegistrationDetails = z.output<typeof registrationDetailsSchema>;

/**
 * The same answers as a profile to save, checked by the profile's own rules (the age limits). `accountName` is the name
 * of the person registering. The short form asks no other name: for themselves it is the profile's name too; for
 * someone else it is kept as the family contact, and the profile's name stays empty until it is given in My Profile.
 */
export function detailsToProfileInput(
  details: RegistrationDetails,
  now: Date,
  accountName: string,
): ProfileInput {
  const other = details.managedFor !== 'self';
  const input = profileInputSchema(now).parse({
    profile: {
      managedFor: details.managedFor,
      fullName: details.fullName ?? accountName,
      dateOfBirth: details.dateOfBirth,
      gender: details.gender,
      maritalStatus: details.maritalStatus,
      religionCode: details.religionCode,
      countryCode: details.countryCode,
      currentDistrictCode: details.countryCode === 'bangladesh' ? details.districtCode : undefined,
      originDistrictCode:
        details.countryCode === 'bangladesh' ? undefined : details.originDistrictCode,
      highestDegreeCode: details.highestDegreeCode,
      occupationCode: details.occupationCode,
      occupationDetail: details.occupationCode === 'other' ? details.occupationDetail : undefined,
      professionCode: details.professionCode,
    },
    contact: {
      phone: details.phone,
      email: details.email,
      contactName: other ? accountName : undefined,
    },
  });
  if (other && !details.fullName) input.profile.fullName = '';
  return input;
}
