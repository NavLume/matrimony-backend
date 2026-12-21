import { Pool } from 'pg';
import pino from 'pino';
import { loadConfig } from '../src/config/env.js';
import { createApiContainer } from '../src/container.js';
import { registrationInputSchema } from '../src/bo/registration.js';

// Development tool: registers one brand-new member through the real registration flow (the same code the website's
// register form calls) and opens the emailed link itself, so a fresh member can be shown from the very first screen.
// Needs MAIL_DRIVER=console (the default locally).
//
//   npx tsx --env-file=.env scripts/create-preview-member.ts <email> <password> "<name>" <phone> [female|male]

const [email, password, name, phone, gender = 'female'] = process.argv.slice(2);
if (!email || !password || !name || !phone)
  throw new Error('email, password, name and phone are required');

const config = loadConfig();
if (config.MAIL_DRIVER !== 'console')
  throw new Error('Only for a local backend with MAIL_DRIVER=console');
const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL, max: 1 });
const agency = (
  await owner.query<{ id: string; name: string }>(
    `SELECT id, name FROM matrimony.agencies WHERE status = 'active' ORDER BY created_at LIMIT 1`,
  )
).rows[0]!;

const container = await createApiContainer(config, pino({ level: 'warn' }));

// The console mailer writes the email to stdout: keep it, to find the link.
let mail = '';
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
  mail += chunk.toString();
  return true;
}) as typeof process.stdout.write;

const input = registrationInputSchema.parse({
  email,
  password,
  displayName: name,
  locale: 'bn',
  acceptTerms: true,
  acceptPrivacy: true,
  details: {
    managedFor: 'self',
    fullName: name,
    dateOfBirth: gender === 'female' ? '1999-05-14' : '1995-02-20',
    gender,
    maritalStatus: 'never_married',
    religionCode: 'islam',
    countryCode: 'bangladesh',
    districtCode: 'dhaka',
    highestDegreeCode: 'bachelors',
    occupationCode: 'salaried',
    professionCode: 'teacher',
    phone,
  },
});
await container.access.startRegistration(
  { agencyId: agency.id, agencyName: agency.name, origin: 'http://localhost:3000' },
  input,
);
await container.access.idle();
process.stdout.write = write;

const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail)?.[1];
if (!token) throw new Error('No registration link was found in the email');
await container.access.verifyEmail(agency.id, token, 'preview-member');

const account = (
  await owner.query<{ id: string }>(
    `SELECT id FROM matrimony.accounts WHERE agency_id = $1 AND email = $2`,
    [agency.id, email],
  )
).rows[0];
console.log(account ? `Created ${email} in ${agency.name}` : 'The account was not created');
await owner.end();
process.exit(0);
