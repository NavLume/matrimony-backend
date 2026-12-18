import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';
import sharp from 'sharp';
import { profileInputSchema } from '../src/bo/profile.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createApiContainer } from '../src/container.js';
import { databaseSsl } from '../src/db/config/tls.js';
import { PasswordHasher } from '../src/security/password-hasher.js';
import type { ProfileActor } from '../src/service/profile-service.js';

// Made-up profiles for testing the member and agent flows on the live site before the real launch (owner,
// 11 December 2026: the site opens for real on 1 January 2027; remove these before then).
//
//   npx tsx scripts/seed-test-profiles.ts --data <dir>            create (people.json, agents.json, photos/ in <dir>)
//   npx tsx scripts/seed-test-profiles.ts --data <dir> --placeholder-photos   same, with plain coloured photos
//   npx tsx scripts/seed-test-profiles.ts --remove                erase them all
//
// On the server: docker compose run --rm -v /opt/msbd/test-profiles:/data:ro tools \
//                  npx tsx scripts/seed-test-profiles.ts --data /data
//
// Every account has an address at testprofile.invalid (a domain that never receives mail): that is how --remove finds
// them. Each person goes through the real services (save, send, review, verification, fee, payment), so what the
// screens show is what a real member in that stage would see. Stages:
//   ready      biodata approved, ID verified, first instalment paid, matches released among the other "ready" ones
//   id_waiting biodata sent and ID sent, both waiting for the agent
//   no_id      biodata sent, no ID yet
//   new        only the registration answers (like a fresh sign-up)

const DOMAIN = 'testprofile.invalid';
const argument = (name: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
const remove = process.argv.includes('--remove');
const placeholders = process.argv.includes('--placeholder-photos');
const dataDir = argument('--data');
const correlation = 'test-profiles';

type Stage = 'ready' | 'id_waiting' | 'no_id' | 'new';
interface Person {
  n: number;
  key: string;
  name: string;
  gender: 'male' | 'female';
  born: string;
  religion: string;
  district: string;
  degree: string;
  occupation: string;
  profession: string;
  stage: Stage;
  email: string;
  phone: string;
  password: string;
  height?: number;
  weight?: number;
  city?: string;
  institution?: string;
  field?: string;
  grad?: number;
  job?: string;
  employer?: string;
  income?: string;
  father?: string;
  fatherJob?: string;
  mother?: string;
  motherJob?: string;
  siblings?: number;
  family?: string;
  practice?: string;
  hobbies?: string;
  about?: string;
}
interface AgentData {
  key: string;
  name: string;
  email: string;
  password: string;
}

const migrationUrl = process.env.MIGRATION_DATABASE_URL;
if (!migrationUrl) throw new Error('MIGRATION_DATABASE_URL is required');
const owner = new Pool({
  connectionString: migrationUrl,
  max: 2,
  ssl: databaseSsl(process.env.DB_SSL !== 'disable', process.env.DB_CA_FILE || undefined),
});
const agencyId = (
  await owner.query<{ id: string }>(
    `SELECT id FROM matrimony.agencies WHERE status = 'active' ORDER BY created_at LIMIT 1`,
  )
).rows[0]!.id;

/** Runs one statement as the owner, inside a transaction with the agency set, as the database functions expect. */
async function asAgency(work: (tx: import('pg').PoolClient) => Promise<void>) {
  const tx = await owner.connect();
  try {
    await tx.query('BEGIN');
    await tx.query("SELECT set_config('app.agency_id', $1, true)", [agencyId]);
    await work(tx);
    await tx.query('COMMIT');
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally {
    tx.release();
  }
}

if (remove) {
  const found = await owner.query<{ id: string; profile_id: string | null }>(
    `SELECT a.id, p.id AS profile_id
       FROM matrimony.accounts a
       LEFT JOIN matrimony.member_profiles p ON p.agency_id = a.agency_id AND p.owner_account_id = a.id
      WHERE a.agency_id = $1 AND a.email LIKE $2 AND a.status <> 'disabled'`,
    [agencyId, `%@${DOMAIN}`],
  );
  for (const row of found.rows)
    await asAgency(async (tx) => {
      if (row.profile_id) {
        await tx.query(
          'DELETE FROM matrimony.website_showcase WHERE agency_id = $1 AND profile_id = $2',
          [agencyId, row.profile_id],
        );
        await tx.query(
          `UPDATE matrimony.member_profiles SET status = 'closed' WHERE agency_id = $1 AND id = $2`,
          [agencyId, row.profile_id],
        );
        await tx.query('SELECT * FROM matrimony.erase_profile_data($1, $2)', [
          agencyId,
          row.profile_id,
        ]);
      }
      // The address and number are freed (so the set can be made again) and the login turned off.
      await tx.query(
        `UPDATE matrimony.accounts SET status = 'disabled', email = $3, phone_e164 = NULL, phone_verified_at = NULL
          WHERE agency_id = $1 AND id = $2`,
        [agencyId, row.id, `removed-${row.id}@${DOMAIN}`],
      );
    });
  await owner.end();
  console.log(`Removed ${found.rows.length} test accounts (profiles erased, logins turned off).`);
  console.log(
    'Photo and document files are left in storage; they are not linked to anyone any more.',
  );
  process.exit(0);
}

if (!dataDir) throw new Error('Give the folder with people.json and agents.json: --data <dir>');
const people = JSON.parse(await readFile(join(dataDir, 'people.json'), 'utf8')) as Person[];
const agentsData = JSON.parse(await readFile(join(dataDir, 'agents.json'), 'utf8')) as AgentData[];

const already = await owner.query(
  `SELECT 1 FROM matrimony.accounts WHERE agency_id = $1 AND email LIKE $2 AND status <> 'disabled' LIMIT 1`,
  [agencyId, `%@${DOMAIN}`],
);
if (already.rowCount) {
  console.log('Test accounts already exist. Run with --remove first to make them again.');
  await owner.end();
  process.exit(0);
}
const phonesTaken = await owner.query<{ phone: string }>(
  `SELECT phone_e164 AS phone FROM matrimony.accounts WHERE agency_id = $1 AND phone_e164 = ANY($2)
   UNION SELECT phone_e164 FROM matrimony.profile_contacts WHERE agency_id = $1 AND phone_e164 = ANY($2)`,
  [agencyId, people.map((p) => p.phone)],
);
if (phonesTaken.rowCount)
  throw new Error(
    `Mobile numbers already in use: ${phonesTaken.rows.map((r) => r.phone).join(', ')}`,
  );

// Photos are read before anything is written, so a missing file stops the run with nothing half made.
const photos = new Map<string, Buffer>();
for (const person of people) {
  if (person.stage === 'new') continue;
  if (placeholders) {
    const hue = (person.n * 37) % 360;
    photos.set(
      person.key,
      await sharp({
        create: { width: 640, height: 800, channels: 3, background: `hsl(${hue}, 35%, 60%)` },
      })
        .jpeg()
        .toBuffer(),
    );
    continue;
  }
  const file = ['jpg', 'jpeg', 'png', 'webp']
    .map((ext) =>
      join(dataDir, 'photos', `${String(person.n).padStart(2, '0')}-${person.key}.${ext}`),
    )
    .find((path) => existsSync(path));
  if (!file)
    throw new Error(
      `Photo missing for ${person.name}: photos/${String(person.n).padStart(2, '0')}-${person.key}.jpg`,
    );
  photos.set(person.key, await readFile(file));
}

/** A plain picture that says what it is, standing in for an identity document. */
const sampleDocument = (name: string) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="860" height="540"><rect width="860" height="540" fill="#eef2f0"/>
       <rect x="20" y="20" width="820" height="500" rx="24" fill="none" stroke="#5b6b63" stroke-width="4"/>
       <text x="60" y="120" font-family="sans-serif" font-size="44" fill="#22302a">TEST DOCUMENT, NOT REAL</text>
       <text x="60" y="220" font-family="sans-serif" font-size="34" fill="#22302a">${name}</text>
       <text x="60" y="300" font-family="sans-serif" font-size="26" fill="#5b6b63">Made for testing the website. Not an identity card.</text></svg>`,
    ),
  )
    .png()
    .toBuffer();

const config = loadConfig();
const container = await createApiContainer(config, createLogger(config));
const hasher = new PasswordHasher();
const NOW = new Date();

const adminId = (
  await owner.query<{ id: string }>(
    `SELECT id FROM matrimony.accounts WHERE agency_id = $1 AND role = 'admin' AND status = 'active' ORDER BY created_at LIMIT 1`,
    [agencyId],
  )
).rows[0]!.id;
const admin: ProfileActor = { agencyId, accountId: adminId, role: 'admin' };

const versions = await owner.query<{ kind: string; version: number }>(
  `SELECT kind, max(version) AS version FROM matrimony.legal_documents WHERE agency_id = $1 GROUP BY kind`,
  [agencyId],
);
const versionOf = (kind: string) => {
  const found = versions.rows.find((row) => row.kind === kind);
  return found ? `agency-v${found.version}` : 'draft-2026-10';
};

async function account(
  role: 'agent' | 'member',
  name: string,
  email: string,
  password: string,
  phone: string | null,
) {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO matrimony.accounts(agency_id, id, role, display_name, email, email_verified_at, phone_e164,
                                    phone_verified_at, auth_issuer, auth_subject, status, locale)
     VALUES ($1, $2::uuid, $3, $4, $5, now(), $6::text, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END,
             'local', ($2::uuid)::text, 'active', 'bn')`,
    [agencyId, id, role, name, email, phone],
  );
  await owner.query(
    `INSERT INTO matrimony.account_credentials(agency_id, account_id, password_hash) VALUES ($1, $2, $3)`,
    [agencyId, id, await hasher.hash(password)],
  );
  if (role === 'member')
    // The agency's current terms, so the member is not stopped by the agree-again page.
    for (const purpose of ['terms', 'privacy'])
      await owner.query(
        `INSERT INTO matrimony.consent_events(agency_id, account_id, purpose, document_version, action)
         VALUES ($1, $2, $3, $4, 'accepted')`,
        [agencyId, id, purpose, versionOf(purpose)],
      );
  return id;
}

/** What registration asks (the "new" stage stops here: no height, so the answers stay unfinished). */
const basics = (p: Person) => ({
  fullName: p.name,
  dateOfBirth: p.born,
  gender: p.gender,
  maritalStatus: 'never_married',
  religionCode: p.religion,
  countryCode: 'BD',
  currentDistrictCode: p.district,
  highestDegreeCode: p.degree,
  occupationCode: p.occupation,
  professionCode: p.profession,
});

const full = (p: Person) => ({
  ...basics(p),
  heightCm: p.height,
  weightKg: p.weight,
  currentCity: p.city,
  originDistrictCode: p.district,
  institutionName: p.institution,
  fieldOfStudy: p.field,
  graduationYear: p.grad,
  jobTitle: p.job,
  employerName: p.employer,
  monthlyIncomeBandCode: p.income,
  fatherName: p.father,
  fatherOccupation: p.fatherJob,
  motherName: p.mother,
  motherOccupation: p.motherJob,
  siblingCount: p.siblings,
  familyStatusCode: p.family,
  religiousPracticeCode: p.practice,
  dietaryPreferenceCode: 'no_restriction',
  smokingCode: 'never',
  childrenCode: 'none',
  relocationCode: 'within_country',
  hobbies: p.hobbies,
  aboutMe: p.about,
  ...(p.occupation === 'other' ? { occupationDetail: 'Student' } : {}),
});

/** Who they look for: the other side's usual age gap, the same religion, never married, a degree. */
const preferencesOf = (p: Person) => {
  const age = NOW.getUTCFullYear() - Number(p.born.slice(0, 4));
  return p.gender === 'male'
    ? {
        ageMin: Math.max(20, age - 9),
        ageMax: age,
        religionCodes: [p.religion],
        maritalStatusCodes: ['never_married'],
        educationMinCode: 'bachelors',
      }
    : {
        ageMin: age,
        ageMax: age + 9,
        religionCodes: [p.religion],
        maritalStatusCodes: ['never_married'],
        educationMinCode: 'bachelors',
      };
};

async function pendingReview(profileId: string, kind: string) {
  const review = await owner.query<{ id: string }>(
    `SELECT id FROM matrimony.profile_reviews
      WHERE agency_id = $1 AND profile_id = $2 AND kind = $3 AND status = 'pending'
      ORDER BY created_at DESC LIMIT 1`,
    [agencyId, profileId, kind],
  );
  return review.rows[0]?.id ?? null;
}

// ---- the two agents
const agents: { data: AgentData; actor: ProfileActor }[] = [];
for (const data of agentsData) {
  const id = await account('agent', data.name, data.email, data.password, null);
  agents.push({ data, actor: { agencyId, accountId: id, role: 'agent' } });
}
// Agent one: numbers 1-5 and 11-15; agent two the rest.
const agentFor = (p: Person) => agents[(p.n - 1) % 10 < 5 ? 0 : 1]!;

interface Made {
  person: Person;
  actor: ProfileActor;
  profileId: string;
  memberCode: string;
}
const made: Made[] = [];

for (const person of people) {
  const accountId = await account(
    'member',
    person.name,
    person.email,
    person.password,
    person.phone,
  );
  const actor: ProfileActor = { agencyId, accountId, role: 'member' };
  const agent = agentFor(person);
  const contact = {
    contactName: person.name,
    contactRelationship: 'self',
    phone: person.phone,
    email: person.email,
  };
  const input = profileInputSchema(NOW).parse(
    person.stage === 'new'
      ? { profile: basics(person), contact }
      : { profile: full(person), contact, preferences: preferencesOf(person) },
  );
  const saved = await container.profiles.save(actor, input);
  const profileId = saved.profile!.id;
  await container.clients.assign(admin, profileId, agent.actor.accountId, correlation);
  const code = await owner.query<{ member_code: string }>(
    'SELECT member_code FROM matrimony.member_profiles WHERE agency_id = $1 AND id = $2',
    [agencyId, profileId],
  );
  made.push({ person, actor, profileId, memberCode: code.rows[0]!.member_code });
  if (person.stage === 'new') {
    console.log(`${person.name}: registered only`);
    continue;
  }

  // The photo, approved by the admin so it can be shown.
  await container.photos.upload(actor, photos.get(person.key)!, correlation);
  const photoReview = await pendingReview(profileId, 'photo_add');
  if (photoReview) await container.reviews.approve(admin, photoReview, {}, correlation);

  // The biodata, sent for checking.
  const sent = await container.profiles.submit(actor, saved.profile!.version, correlation);
  if (person.stage === 'no_id') {
    console.log(`${person.name}: biodata sent, no ID`);
    continue;
  }

  // The ID, sent by the member.
  await container.verification.submit(
    actor,
    { kind: 'own' } as never,
    'nid',
    await sampleDocument(person.name),
    'image/png',
    correlation,
  );
  if (person.stage === 'id_waiting') {
    console.log(`${person.name}: biodata and ID waiting for the agent`);
    continue;
  }

  // Ready: the agent approves both, everyone may see them, the fee is agreed and the first part paid at the office.
  await container.reviews.approve(admin, sent.pendingReview!.id, {}, correlation);
  await container.verification.approve(
    agent.actor,
    profileId,
    ['photo', 'marital_status'],
    correlation,
  );
  await container.photos.setVisibility(agent.actor, 1, correlation, { kind: 'client', profileId });
  // "Ask as you go" (18 December 2026): the total fee, then the first payment asked for.
  await container.payments.setTotalFee(agent.actor, profileId, { amount: 50000 }, correlation);
  const plan = await container.payments.createAsk(
    agent.actor,
    profileId,
    { name: 'Registration fee', amount: 20000 },
    correlation,
  );
  const first = plan.asks[0]!;
  await container.payments.recordOfficePayment(
    agent.actor,
    profileId,
    first.requestId!,
    { amount: 20000 },
    correlation,
  );
  console.log(`${person.name}: ready (approved, verified, first instalment paid)`);
}

// ---- matches: each ready person gets the ready people of the other side, never a real member
const ready = made.filter((m) => m.person.stage === 'ready');
const readyIds = new Set(ready.map((m) => m.profileId));
for (const client of ready) {
  const agent = agentFor(client.person).actor;
  // The agent who looks after the client asks for candidates; another agent's client is released by the admin.
  await container.candidates.generate(admin, client.profileId);
  const proposed = await container.candidates.list(admin, client.profileId, {
    state: 'proposed',
    limit: 100,
  } as never);
  const others = proposed.items
    .map((item: { candidateId: string }) => item.candidateId)
    .filter((id: string) => readyIds.has(id));
  if (others.length)
    await container.candidates.release(
      agent,
      client.profileId,
      { candidateIds: others } as never,
      correlation,
    );
  console.log(`${client.person.name}: ${others.length} matches released`);
}

await container.close();
await owner.end();

console.log('\nMember IDs (add them to credentials.md):');
for (const m of made)
  console.log(`${String(m.person.n).padStart(2)}  ${m.memberCode}  ${m.person.name}`);
console.log('\nRemove before the launch: npx tsx scripts/seed-test-profiles.ts --remove');
process.exit(0);
