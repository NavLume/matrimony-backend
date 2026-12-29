/**
 * The one list of profile columns. The SQL, the row validation and the mapping to the API's
 * camelCase names are all generated from it, so a field cannot be added to one and forgotten
 * in another. Every name here is a fixed identifier written in code, never user input.
 */
export type ColumnKind =
  'text' | 'int' | 'date' | 'list' | 'siblings' | 'relatives' | 'education' | 'jobs';

export interface ColumnSpec {
  /** The field name in the API and in the review request's stored changes. */
  key: string;
  column: string;
  kind: ColumnKind;
  /** NOT NULL in the database. */
  required?: boolean;
  /** What a field the client left out is stored as, when that is not simply nothing. */
  empty?: string;
}

const text = (key: string, column: string, required = false): ColumnSpec => ({
  key,
  column,
  kind: 'text',
  required,
});
const int = (key: string, column: string): ColumnSpec => ({ key, column, kind: 'int' });
const list = (key: string, column: string): ColumnSpec => ({
  key,
  column,
  kind: 'list',
  required: true,
});

export const PROFILE_COLUMNS: readonly ColumnSpec[] = [
  text('managedFor', 'managed_for', true),
  text('fullName', 'full_name', true),
  text('nickname', 'nickname'),
  { key: 'dateOfBirth', column: 'date_of_birth', kind: 'date' },
  { ...text('dateOfBirthPrecision', 'date_of_birth_precision', true), empty: 'day' },
  text('gender', 'gender'),
  text('maritalStatus', 'marital_status'),
  int('heightCm', 'height_cm'),
  int('weightKg', 'weight_kg'),
  text('complexionCode', 'complexion_code'),
  text('bloodGroup', 'blood_group'),
  text('nationalityCode', 'nationality_code', true),
  text('languages', 'languages'),
  text('healthInfo', 'health_info'),
  text('religionCode', 'religion_code'),
  text('sectCode', 'sect_code'),
  text('currentCity', 'current_city'),
  text('currentDistrictCode', 'current_district_code'),
  text('originDistrictCode', 'origin_district_code'),
  text('birthPlace', 'birth_place'),
  text('highestDegreeCode', 'highest_degree_code'),
  text('institutionName', 'institution_name'),
  text('fieldOfStudy', 'field_of_study'),
  int('graduationYear', 'graduation_year'),
  { key: 'educationHistory', column: 'education_history', kind: 'education', required: true },
  text('occupationCode', 'occupation_code'),
  text('occupationDetail', 'occupation_detail'),
  text('jobTitle', 'job_title'),
  text('employerName', 'employer_name'),
  text('monthlyIncomeBandCode', 'monthly_income_band_code'),
  { key: 'pastJobs', column: 'past_jobs', kind: 'jobs', required: true },
  text('fatherName', 'father_name'),
  text('fatherOccupation', 'father_occupation'),
  text('fatherEducation', 'father_education'),
  text('fatherLifeStatus', 'father_life_status'),
  text('motherName', 'mother_name'),
  text('motherOccupation', 'mother_occupation'),
  text('motherEducation', 'mother_education'),
  text('motherLifeStatus', 'mother_life_status'),
  int('siblingCount', 'sibling_count'),
  { key: 'siblings', column: 'siblings', kind: 'siblings', required: true },
  { key: 'relatives', column: 'relatives', kind: 'relatives', required: true },
  text('familyStatusCode', 'family_status_code'),
  text('homeInfo', 'home_info'),
  text('religiousPracticeCode', 'religious_practice_code'),
  text('dietaryPreferenceCode', 'dietary_preference_code'),
  text('professionCode', 'profession_code'),
  text('smokingCode', 'smoking_code'),
  text('childrenCode', 'children_code'),
  text('relocationCode', 'relocation_code'),
  text('countryCode', 'country_code'),
  text('hobbies', 'hobbies'),
  text('aboutMe', 'about_me'),
];

export const CONTACT_COLUMNS: readonly ColumnSpec[] = [
  text('contactName', 'contact_name'),
  text('contactRelationship', 'contact_relationship'),
  text('contactPhone', 'contact_phone_e164'),
  text('phone', 'phone_e164'),
  text('whatsappPhone', 'whatsapp_e164'),
  text('email', 'email'),
  text('presentAddress', 'present_address'),
  text('permanentAddress', 'permanent_address'),
  text('birthRegistrationNumber', 'birth_registration_no'),
];

export const PREFERENCE_COLUMNS: readonly ColumnSpec[] = [
  int('ageMin', 'age_min'),
  int('ageMax', 'age_max'),
  int('heightMinCm', 'height_min_cm'),
  int('heightMaxCm', 'height_max_cm'),
  list('religionCodes', 'religion_codes'),
  list('sectCodes', 'sect_codes'),
  list('maritalStatusCodes', 'marital_status_codes'),
  text('educationMinCode', 'education_min_code'),
  list('occupationCodes', 'occupation_codes'),
  list('districtCodes', 'district_codes'),
  text('incomeMinBandCode', 'income_min_band_code'),
  text('incomeMaxBandCode', 'income_max_band_code'),
  list('familyStatusCodes', 'family_status_codes'),
  list('professionCodes', 'profession_codes'),
  list('complexionCodes', 'complexion_codes'),
  list('religiousPracticeCodes', 'religious_practice_codes'),
  list('dietaryPreferenceCodes', 'dietary_preference_codes'),
  list('smokingCodes', 'smoking_codes'),
  list('childrenCodes', 'children_codes'),
  list('relocationCodes', 'relocation_codes'),
  text('partnerNote', 'partner_note'),
];

/** The columns that hold a list of objects as JSON. */
export const isJsonColumn = (spec: ColumnSpec) =>
  ['siblings', 'relatives', 'education', 'jobs'].includes(spec.kind);

/** The value to store for a field the client left out: an empty list or nothing. */
export const emptyValue = (spec: ColumnSpec): null | string | never[] =>
  spec.kind === 'list' || isJsonColumn(spec) ? [] : (spec.empty ?? null);
