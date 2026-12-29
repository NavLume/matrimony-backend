import { randomInt } from 'node:crypto';
import { z } from 'zod';
import {
  BLOOD_GROUPS,
  CHILDREN_STATUSES,
  COMPLEXIONS,
  DEGREES,
  DIETARY_PREFERENCES,
  DISTRICTS,
  EDUCATION_LEVELS,
  FAMILY_STATUSES,
  GENDERS,
  INCOME_BANDS,
  LIFE_STATUSES,
  MANAGED_FOR,
  MARITAL_STATUSES,
  OCCUPATIONS,
  PROFESSIONS,
  RELATIVE_RELATIONS,
  RELIGIONS,
  RELIGIOUS_PRACTICES,
  isCountryCode,
  RELOCATION_OPTIONS,
  SECTS,
  SMOKING_HABITS,
} from './dictionaries.js';

/**
 * A member's own profile: biodata, private contact details and partner preferences.
 *
 * Validation messages are stable keys, not sentences. The frontend turns a key such as
 * `required` or `invalidDate` into the reader's language. Anything the client may not set
 * (owner, status, version, member code, assigned agent) is deliberately not part of the input,
 * and unknown fields are rejected.
 */

const fail = (key: string) => ({ error: key });
const blankToNull = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? null : value;
const blankToUndefined = (value: unknown) => blankToNull(value) ?? undefined;

const code = <T extends string>(values: readonly T[]) =>
  z.custom<T>(
    (value) => typeof value === 'string' && (values as readonly string[]).includes(value),
    {
      error: 'invalidOption',
    },
  );
const optionalCode = <T extends string>(values: readonly T[]) =>
  z.preprocess(blankToNull, code(values).nullable().default(null));
const codeList = <T extends string>(values: readonly T[]) =>
  z
    .preprocess(
      (value) => value ?? undefined,
      z.array(code(values)).max(values.length, fail('invalid')).default([]),
    )
    // Unique, and in the dictionary's own order, so equal choices always compare equal.
    .transform((list): T[] => values.filter((value) => list.includes(value)));

const text = (max: number) =>
  z.preprocess(blankToNull, z.string().trim().max(max, fail('tooLong')).nullable().default(null));
/**
 * An answer newer than the apps on some phones: left out, it stays undefined, so the saved one can be kept
 * (`NEWER_FIELDS`). An empty one still clears it.
 */
const newer = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (value === undefined ? undefined : blankToNull(value)),
    schema.nullable().optional(),
  );
const newerText = (max: number) => newer(z.string().trim().max(max, fail('tooLong')));
const newerCode = <T extends string>(values: readonly T[]) => newer(code(values));

const wholeNumber = (min: number, max: number) =>
  z.preprocess(
    blankToNull,
    z
      .number(fail('invalid'))
      .int(fail('invalid'))
      .min(min, fail('outOfRange'))
      .max(max, fail('outOfRange'))
      .nullable()
      .default(null),
  );

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
/** The lowest age anyone may have or look for: Bangladesh's legal minimum marriage age for a bride. */
export const MIN_AGE = 18;
/** Bangladesh's legal minimum marriage age for a groom. */
export const MIN_AGE_MALE = 21;
export const MAX_AGE = 100;

/**
 * The legal minimum age for the person a profile is for: 21 for a man, 18 for a woman. While the
 * gender is not chosen yet the lower limit applies; the check runs again once it is chosen.
 */
export const minimumAgeFor = (gender: string | null | undefined): number =>
  gender === 'male' ? MIN_AGE_MALE : MIN_AGE;

/**
 * What is wrong with a date of birth for a person of this gender, or null when it is acceptable.
 * The same key (`underAge`) is used for both genders; the message explains the rule for both.
 */
export function dateOfBirthProblem(
  dateOfBirth: string,
  gender: string | null | undefined,
  now: Date,
): 'invalidDate' | 'underAge' | 'tooOld' | null {
  const age = ageOn(dateOfBirth, now);
  if (age === null || age < 0) return 'invalidDate';
  if (age < minimumAgeFor(gender)) return 'underAge';
  if (age > MAX_AGE) return 'tooOld';
  return null;
}

/** Whole years between a calendar date written as YYYY-MM-DD and `today`, or null if it is not a real date. */
export function ageOn(dateOfBirth: string, today: Date): number | null {
  const match = YMD.exec(dateOfBirth);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const born = new Date(Date.UTC(year, month - 1, day));
  if (
    born.getUTCFullYear() !== year ||
    born.getUTCMonth() !== month - 1 ||
    born.getUTCDate() !== day
  )
    return null;
  let age = today.getUTCFullYear() - year;
  const birthdayPassed =
    today.getUTCMonth() > month - 1 ||
    (today.getUTCMonth() === month - 1 && today.getUTCDate() >= day);
  if (!birthdayPassed) age -= 1;
  return age;
}

/**
 * How much of a date of birth is known (owner, 29 December 2026): many paper biodatas give only the year. The date
 * itself is then the middle of the known period, so an age is a fair estimate; that day is never shown to anyone.
 */
export const BIRTH_DATE_PRECISIONS = ['day', 'month', 'year'] as const;
export type BirthDatePrecision = (typeof BIRTH_DATE_PRECISIONS)[number];

/** The date kept for what is known: 1 July of a year, the 15th of a month, or the date itself. */
export function storedBirthDate(date: string, precision: BirthDatePrecision): string {
  if (precision === 'year') return `${date.slice(0, 4)}-07-01`;
  if (precision === 'month') return `${date.slice(0, 7)}-15`;
  return date;
}

/** The last day the person can have been born on, going by what is known. */
export function latestBirthDate(date: string, precision: BirthDatePrecision): string {
  if (precision === 'year') return `${date.slice(0, 4)}-12-31`;
  if (precision === 'month') {
    const last = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0));
    return `${date.slice(0, 7)}-${String(last.getUTCDate()).padStart(2, '0')}`;
  }
  return date;
}

/** Whether someone born in the known period may still be below the legal minimum age. */
export function mayBeUnderAge(
  date: string,
  precision: BirthDatePrecision,
  gender: string | null | undefined,
  now: Date,
): boolean {
  const age = ageOn(latestBirthDate(date, precision), now);
  return age !== null && age < minimumAgeFor(gender);
}

const E164 = /^\+[1-9][0-9]{7,14}$/;

/** The longest "what exactly do you do?" answer, for a type of work of "other". The database holds the same limit. */
export const OCCUPATION_DETAIL_MAX = 80;

export const SIBLING_KINDS = ['brother', 'sister'] as const;
export const SIBLING_MARITAL = ['married', 'unmarried'] as const;
export const SIBLING_SENIORITY = ['elder', 'younger'] as const;
/** The most brothers and sisters written down one by one. The database holds the same limit. */
export const SIBLINGS_MAX = 20;

/** One brother or sister. The name is for the agency only: another family never reads it. */
export interface Sibling {
  name: string | null;
  kind: (typeof SIBLING_KINDS)[number] | null;
  occupation: string | null;
  maritalStatus: (typeof SIBLING_MARITAL)[number] | null;
  /** Older or younger than the person the biodata is about. */
  seniority: (typeof SIBLING_SENIORITY)[number] | null;
  education: string | null;
}

/** The most relatives written down. The database holds the same limit. */
export const RELATIVES_MAX = 60;

/**
 * A grandparent, uncle, aunt or other relative. Another family reads the whole entry, the name included (owner,
 * 26 December 2026). `count` is for relatives not named one by one ("6 maternal aunts").
 */
export interface Relative {
  relation: (typeof RELATIVE_RELATIONS)[number] | null;
  name: string | null;
  occupation: string | null;
  deceased: boolean;
  count: number | null;
}

/** Brothers and sisters one by one. An entry with nothing in it is dropped. Left out: the saved ones are kept. */
const siblings = z
  .array(
    z
      .object({
        name: text(100),
        kind: optionalCode(SIBLING_KINDS),
        occupation: text(100),
        maritalStatus: optionalCode(SIBLING_MARITAL),
        seniority: optionalCode(SIBLING_SENIORITY),
        education: text(150),
      })
      .strict(),
    fail('invalid'),
  )
  .max(SIBLINGS_MAX, fail('tooLong'))
  .transform((list): Sibling[] =>
    list.filter(
      (one) =>
        one.name ||
        one.kind ||
        one.occupation ||
        one.maritalStatus ||
        one.seniority ||
        one.education,
    ),
  )
  .nullish()
  .transform((list) => (list === null ? [] : list));

/** Relatives one by one. An entry that says nothing beyond the relation is dropped. Left out: the saved ones are kept. */
const relatives = z
  .array(
    z
      .object({
        relation: optionalCode(RELATIVE_RELATIONS),
        name: text(100),
        occupation: text(150),
        deceased: z.boolean(fail('invalid')).default(false),
        count: wholeNumber(1, 30),
      })
      .strict(),
    fail('invalid'),
  )
  .max(RELATIVES_MAX, fail('tooLong'))
  .transform((list): Relative[] =>
    list.filter((one) => one.name || one.occupation || one.count !== null),
  )
  .nullish()
  .transform((list) => (list === null ? [] : list));

/** The most exams or earlier jobs written down. The database holds the same limit. */
export const HISTORY_MAX = 10;

/** One exam or degree, all in the family's own words ("SSC", "2013", "GPA 5"). Another family reads it. */
export interface EducationEntry {
  degree: string | null;
  institution: string | null;
  subject: string | null;
  year: string | null;
  result: string | null;
}

/** One earlier job. Another family reads it. */
export interface PastJob {
  title: string | null;
  employer: string | null;
  years: string | null;
}

/** A list of written entries. One with nothing in it is dropped. Left out: the saved ones are kept. */
const history = <S extends z.ZodRawShape>(shape: S) =>
  z
    .array(z.object(shape).strict(), fail('invalid'))
    .max(HISTORY_MAX, fail('tooLong'))
    .transform((list) => list.filter((one) => Object.values(one).some(Boolean)))
    .nullish()
    .transform((list) => (list === null ? [] : list));
const educationHistory = history({
  degree: text(100),
  institution: text(150),
  subject: text(100),
  year: text(30),
  result: text(50),
});
const pastJobs = history({ title: text(100), employer: text(150), years: text(50) });

/** Built per request because the age limits depend on today's date. */
export function profileInputSchema(now: Date = new Date()) {
  const dateOfBirth = z.preprocess(
    blankToNull,
    z
      .string()
      .nullable()
      .default(null)
      // The limits that hold whatever the gender. The groom's higher minimum is checked on the
      // whole profile below, where the gender can be seen.
      .superRefine((value, ctx) => {
        if (value === null) return;
        const problem = dateOfBirthProblem(value, null, now);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      }),
  );

  const profile = z
    .object({
      managedFor: z.preprocess(blankToUndefined, code(MANAGED_FOR).default('self')),
      fullName: z
        .string(fail('required'))
        .trim()
        .min(1, fail('required'))
        .max(100, fail('tooLong')),
      /** For the agency only. */
      nickname: newerText(60),
      dateOfBirth,
      /** Left out by an older app: the saved one stays while the date does (`birthPrecisionOf`). */
      dateOfBirthPrecision: newerCode(BIRTH_DATE_PRECISIONS),
      gender: optionalCode(GENDERS),
      maritalStatus: optionalCode(MARITAL_STATUSES),
      heightCm: wholeNumber(100, 250),
      weightKg: wholeNumber(20, 300),
      complexionCode: optionalCode(COMPLEXIONS),
      bloodGroup: optionalCode(BLOOD_GROUPS),
      nationalityCode: z.preprocess(
        blankToUndefined,
        z
          .string()
          .regex(/^[A-Z]{2}$/, fail('invalid'))
          .default('BD'),
      ),
      languages: newerText(150),
      /** For the agency only. */
      healthInfo: newerText(500),
      religionCode: optionalCode(RELIGIONS),
      sectCode: optionalCode(SECTS),
      currentCity: text(100),
      currentDistrictCode: optionalCode(DISTRICTS),
      originDistrictCode: optionalCode(DISTRICTS),
      birthPlace: newerText(150),
      highestDegreeCode: optionalCode(DEGREES),
      institutionName: text(150),
      fieldOfStudy: text(100),
      graduationYear: wholeNumber(1950, now.getUTCFullYear() + 8),
      educationHistory,
      occupationCode: optionalCode(OCCUPATIONS),
      /** What exactly the person does when the type of work is "other". Dropped for any other type. */
      occupationDetail: text(OCCUPATION_DETAIL_MAX),
      jobTitle: text(100),
      employerName: text(150),
      monthlyIncomeBandCode: optionalCode(INCOME_BANDS),
      pastJobs,
      fatherName: text(100),
      fatherOccupation: text(100),
      fatherEducation: newerText(150),
      fatherLifeStatus: newerCode(LIFE_STATUSES),
      motherName: text(100),
      motherOccupation: text(100),
      motherEducation: newerText(150),
      motherLifeStatus: newerCode(LIFE_STATUSES),
      siblingCount: wholeNumber(0, 30),
      siblings,
      relatives,
      familyStatusCode: optionalCode(FAMILY_STATUSES),
      /** Own house, flat or land, in the family's own words. */
      homeInfo: newerText(300),
      religiousPracticeCode: optionalCode(RELIGIOUS_PRACTICES),
      dietaryPreferenceCode: optionalCode(DIETARY_PREFERENCES),
      professionCode: optionalCode(PROFESSIONS),
      smokingCode: optionalCode(SMOKING_HABITS),
      childrenCode: optionalCode(CHILDREN_STATUSES),
      relocationCode: optionalCode(RELOCATION_OPTIONS),
      countryCode: z.preprocess(
        blankToNull,
        z.string().refine(isCountryCode, fail('invalidOption')).nullable().default(null),
      ),
      hobbies: text(500),
      aboutMe: text(2000),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.dateOfBirth === null) return;
      // Only what the field's own check above cannot see, so a problem is never reported twice.
      if (dateOfBirthProblem(value.dateOfBirth, null, now) !== null) return;
      if (mayBeUnderAge(value.dateOfBirth, value.dateOfBirthPrecision ?? 'day', value.gender, now))
        ctx.addIssue({ code: 'custom', message: 'underAge', path: ['dateOfBirth'] });
    })
    // Only what is known is kept: a day sent with "year" is not.
    .transform((value) =>
      value.dateOfBirth === null
        ? value
        : {
            ...value,
            dateOfBirth: storedBirthDate(value.dateOfBirth, value.dateOfBirthPrecision ?? 'day'),
          },
    )
    // The work detail belongs to "other" only: a changed type of work never keeps an old detail.
    .transform((value) =>
      value.occupationCode === 'other' ? value : { ...value, occupationDetail: null },
    );

  const contact = z.preprocess(
    (value) => value ?? {},
    z
      .object({
        contactName: text(100),
        contactRelationship: text(50),
        /** The number of the contact person. Left out (an older app does not know it): the saved one is kept. */
        contactPhone: z.preprocess(
          (value) => (value === undefined ? undefined : blankToNull(value)),
          z.string().regex(E164, fail('invalidPhone')).nullable().optional(),
        ),
        phone: z.preprocess(
          blankToNull,
          z.string().regex(E164, fail('invalidPhone')).nullable().default(null),
        ),
        /** For the agency only. */
        whatsappPhone: newer(z.string().regex(E164, fail('invalidPhone'))),
        email: z.preprocess(
          blankToNull,
          z
            .string()
            .trim()
            .toLowerCase()
            .max(200, fail('tooLong'))
            .pipe(z.email(fail('invalidEmail')))
            .nullable()
            .default(null),
        ),
        /** Another family reads it with the shared contact details, once connected. */
        presentAddress: newerText(300),
        permanentAddress: text(300),
        /** For the agency only. */
        birthRegistrationNumber: newer(
          z
            .string()
            .trim()
            .max(30, fail('tooLong'))
            .regex(/^[0-9A-Za-z -]*$/, fail('invalid')),
        ),
      })
      .strict(),
  );

  const ordered = (list: readonly string[], low: string | null, high: string | null) =>
    low === null || high === null || list.indexOf(low) <= list.indexOf(high);

  const preferences = z.preprocess(
    (value) => familyStatusFromMinimum(value ?? {}),
    z
      .object({
        ageMin: wholeNumber(MIN_AGE, MAX_AGE),
        ageMax: wholeNumber(MIN_AGE, MAX_AGE),
        heightMinCm: wholeNumber(100, 250),
        heightMaxCm: wholeNumber(100, 250),
        religionCodes: codeList(RELIGIONS),
        sectCodes: codeList(SECTS),
        maritalStatusCodes: codeList(MARITAL_STATUSES),
        educationMinCode: optionalCode(EDUCATION_LEVELS),
        occupationCodes: codeList(OCCUPATIONS),
        districtCodes: codeList(DISTRICTS),
        incomeMinBandCode: optionalCode(INCOME_BANDS),
        incomeMaxBandCode: optionalCode(INCOME_BANDS),
        familyStatusCodes: codeList(FAMILY_STATUSES),
        professionCodes: codeList(PROFESSIONS),
        complexionCodes: codeList(COMPLEXIONS),
        religiousPracticeCodes: codeList(RELIGIOUS_PRACTICES),
        dietaryPreferenceCodes: codeList(DIETARY_PREFERENCES),
        smokingCodes: codeList(SMOKING_HABITS),
        childrenCodes: codeList(CHILDREN_STATUSES),
        relocationCodes: codeList(RELOCATION_OPTIONS),
        /** Who they are looking for in their own words. Another family reads it; scoring never does. */
        partnerNote: newerText(1000),
      })
      .strict()
      .superRefine((value, ctx) => {
        if (value.ageMin !== null && value.ageMax !== null && value.ageMin > value.ageMax)
          ctx.addIssue({ code: 'custom', message: 'rangeOrder', path: ['ageMax'] });
        if (
          value.heightMinCm !== null &&
          value.heightMaxCm !== null &&
          value.heightMinCm > value.heightMaxCm
        )
          ctx.addIssue({ code: 'custom', message: 'rangeOrder', path: ['heightMaxCm'] });
        if (!ordered(INCOME_BANDS, value.incomeMinBandCode, value.incomeMaxBandCode))
          ctx.addIssue({ code: 'custom', message: 'rangeOrder', path: ['incomeMaxBandCode'] });
      }),
  );

  return z
    .object({
      // The version the client last saw. Required when changing an existing profile.
      version: z.number().int().positive().nullish(),
      profile,
      contact,
      preferences,
    })
    .strict();
}

/**
 * Family status in the preferences is a list since 17 December 2026 (migration 102). An older app still sends the
 * single minimum `familyStatusMinCode`: it is read as that status and every higher one, and dropped, unless the new
 * list is given too (the list wins). Anything that is not a known status is left for the schema to refuse.
 */
export function familyStatusFromMinimum(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('familyStatusMinCode' in value))
    return value;
  const { familyStatusMinCode: minimum, ...rest } = value as Record<string, unknown>;
  const given = rest.familyStatusCodes;
  if (Array.isArray(given) && given.length > 0) return rest;
  const at = FAMILY_STATUSES.indexOf(minimum as (typeof FAMILY_STATUSES)[number]);
  if (minimum === null || minimum === undefined || minimum === '') return rest;
  if (at < 0) return { ...rest, familyStatusCodes: [minimum] };
  return { ...rest, familyStatusCodes: FAMILY_STATUSES.slice(at) };
}

export type ProfileInput = z.output<ReturnType<typeof profileInputSchema>>;
export type ProfileContent = ProfileInput['profile'];
export type ProfileContact = ProfileInput['contact'];
export type ProfilePreferences = ProfileInput['preferences'];

/**
 * Fields the apps on some phones do not know. A request that leaves one out keeps what is saved and does not empty
 * it; the second value is what stands when nothing was saved.
 */
export const NEWER_FIELDS = {
  profile: {
    siblings: [],
    relatives: [],
    fatherEducation: null,
    fatherLifeStatus: null,
    motherEducation: null,
    motherLifeStatus: null,
    nickname: null,
    languages: null,
    healthInfo: null,
    birthPlace: null,
    educationHistory: [],
    pastJobs: [],
    homeInfo: null,
  },
  contact: {
    contactPhone: null,
    whatsappPhone: null,
    presentAddress: null,
    birthRegistrationNumber: null,
  },
  preferences: { partnerNote: null },
} as const;

/**
 * How much of the date is known once a request is saved. An older app sends the date alone: the same date keeps
 * what was saved, another date is a whole one.
 */
export const birthPrecisionOf = (
  given: Pick<ProfileContent, 'dateOfBirth' | 'dateOfBirthPrecision'>,
  saved?: Pick<ProfileContent, 'dateOfBirth' | 'dateOfBirthPrecision'>,
): BirthDatePrecision => {
  if (given.dateOfBirth === null) return 'day';
  if (given.dateOfBirthPrecision) return given.dateOfBirthPrecision;
  return (given.dateOfBirth === saved?.dateOfBirth && saved.dateOfBirthPrecision) || 'day';
};

/** The editable content of a profile, as saved and as shown back to its owner. */
export interface ProfileData {
  profile: ProfileContent;
  contact: ProfileContact;
  preferences: ProfilePreferences;
}

export type ProfileStatus =
  'draft' | 'pending_review' | 'rejected' | 'active' | 'paused' | 'matched' | 'closed';

/** Only the fields that differ, in the same shape as the content. Stored with a review request. */
export interface ProposedChanges {
  profile?: Partial<ProfileContent>;
  contact?: Partial<ProfileContact>;
  preferences?: Partial<ProfilePreferences>;
}

/** What a profile needs before it can be submitted for review (a development default). */
export const REQUIRED_FOR_SUBMISSION = [
  'profile.fullName',
  'profile.dateOfBirth',
  'profile.gender',
  'profile.maritalStatus',
  'profile.heightCm',
  'profile.religionCode',
  'profile.currentDistrictCode',
  'profile.highestDegreeCode',
  'profile.occupationCode',
  'contact.phone',
] as const;

const valueAt = (data: ProfileData, path: string): unknown => {
  const [section, key] = path.split('.') as [keyof ProfileData, string];
  return (data[section] as Record<string, unknown>)[key];
};

/**
 * Asked in addition when the profile is for someone else (a child, a sibling, a relative or another
 * person): the account is then used by a family member, and the agency needs to know who they are.
 */
export const REQUIRED_WHEN_FOR_SOMEONE_ELSE = [
  'contact.contactName',
  'contact.contactRelationship',
] as const;

/**
 * What staff may leave empty for a client they entered themselves (owner, 29 December 2026): a paper biodata often has
 * neither, and the client should still go live. A member who fills in their own biodata gives both. An empty one counts
 * as "not known" in matching, never as a mismatch.
 */
export const OPTIONAL_WHEN_ASSISTED: readonly string[] = [
  'profile.heightCm',
  'profile.currentDistrictCode',
];

/** The paths this profile needs before it can be submitted. `assisted`: staff keep it, the client has no login. */
export function requiredPaths(data: ProfileData, assisted = false): readonly string[] {
  const paths: string[] = REQUIRED_FOR_SUBMISSION.filter(
    (path) => !assisted || !OPTIONAL_WHEN_ASSISTED.includes(path),
  );
  if (data.profile.managedFor && data.profile.managedFor !== 'self')
    paths.push(...REQUIRED_WHEN_FOR_SOMEONE_ELSE);
  // "Other" alone says nothing about the person's work, so what they do is asked too (owner, 1 Dec 2026).
  if (data.profile.occupationCode === 'other') paths.push('profile.occupationDetail');
  return paths;
}

/** The required paths that are still empty. */
export function missingRequired(data: ProfileData, assisted = false): string[] {
  return requiredPaths(data, assisted).filter((path) => {
    const value = valueAt(data, path);
    return (
      value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
    );
  });
}

/** What changed between the published content and a proposed version. Empty when nothing did. */
export function diffProfileData(current: ProfileData, next: ProfileData): ProposedChanges {
  const changes: ProposedChanges = {};
  for (const section of ['profile', 'contact', 'preferences'] as const) {
    const before = current[section] as Record<string, unknown>;
    const after = next[section] as Record<string, unknown>;
    const changed: Record<string, unknown> = {};
    for (const key of Object.keys(after)) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = after[key];
    }
    if (Object.keys(changed).length > 0) (changes as Record<string, unknown>)[section] = changed;
  }
  return changes;
}

export const isEmptyChange = (changes: ProposedChanges) => Object.keys(changes).length === 0;

/** The published content with a request's changes applied: what approving the request produces. */
export function applyChanges(current: ProfileData, changes: ProposedChanges): ProfileData {
  return {
    profile: { ...current.profile, ...changes.profile },
    contact: { ...current.contact, ...changes.contact },
    preferences: { ...current.preferences, ...changes.preferences },
  };
}

/** One field a reviewer is asked to look at: where it is, and its value before and after. */
export interface FieldChange {
  /** For example `profile.heightCm`. */
  path: string;
  before: unknown;
  after: unknown;
}

const isEmptyValue = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.length === 0);

const BIRTH_DATE_KEYS = ['dateOfBirth', 'dateOfBirthPrecision'];

/**
 * A changed date of birth. How much of it is known goes with it whenever it is not a whole date on both sides, and
 * the date goes with a change of that alone, so the reviewer's page can always write out just what is known.
 */
function birthDateChange(current: ProfileData, { profile }: ProposedChanges): FieldChange[] {
  if (!profile || !BIRTH_DATE_KEYS.some((key) => key in profile)) return [];
  const before = current.profile;
  const after = { ...before, ...profile };
  const known = [before.dateOfBirthPrecision ?? 'day', after.dateOfBirthPrecision ?? 'day'];
  return [
    {
      path: 'profile.dateOfBirth',
      before: before.dateOfBirth ?? null,
      after: after.dateOfBirth ?? null,
    },
    ...(known.some((one) => one !== 'day')
      ? [{ path: 'profile.dateOfBirthPrecision', before: known[0], after: known[1] }]
      : []),
  ];
}

/** The fields a request changes, each with the published value and the proposed one. */
export function describeChanges(current: ProfileData, changes: ProposedChanges): FieldChange[] {
  const out: FieldChange[] = [];
  for (const section of ['profile', 'contact', 'preferences'] as const) {
    const before = current[section] as Record<string, unknown>;
    const proposed = (changes[section] ?? {}) as Record<string, unknown>;
    for (const [key, after] of Object.entries(proposed)) {
      if (section === 'profile' && BIRTH_DATE_KEYS.includes(key)) continue;
      out.push({ path: `${section}.${key}`, before: before[key] ?? null, after });
    }
  }
  return [...birthDateChange(current, changes), ...out];
}

/** Everything filled in on a profile, for a first submission where nothing was published before. */
export function describeContent(data: ProfileData): FieldChange[] {
  const out: FieldChange[] = [];
  for (const section of ['profile', 'contact', 'preferences'] as const) {
    for (const [key, value] of Object.entries(data[section] as Record<string, unknown>)) {
      if (key === 'dateOfBirthPrecision' && value === 'day') continue;
      if (!isEmptyValue(value)) out.push({ path: `${section}.${key}`, before: null, after: value });
    }
  }
  return out;
}

/** A member code such as M0483921. Random so codes do not reveal how many members there are. */
export function newMemberCode(): string {
  return `M${randomInt(0, 10_000_000).toString().padStart(7, '0')}`;
}
