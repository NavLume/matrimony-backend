import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { z } from 'zod';
import { emailSchema, newPasswordSchema, passwordMatchesEmail } from '../src/bo/credentials.js';
import { databaseSsl } from '../src/db/config/tls.js';
import { PasswordHasher } from '../src/security/password-hasher.js';
import { readHidden } from './read-hidden.js';

// The people of the platform owners' panel. This is the only way to add one: the running server cannot. It uses the
// migration (owner) connection and asks for the password without showing it.
//
//   npm run platform:operator -- add --email <email> --name "<name>"
//   npm run platform:operator -- password --email <email>
//   npm run platform:operator -- disable --email <email>      (signed out at once; `enable` undoes it)
//   npm run platform:operator -- list
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { email: { type: 'string' }, name: { type: 'string' } },
});
const command = z.enum(['add', 'password', 'disable', 'enable', 'list']).parse(positionals[0]);
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error('MIGRATION_DATABASE_URL is required');

const pool = new Pool({
  connectionString: url,
  max: 1,
  ssl: databaseSsl(process.env.DB_SSL !== 'disable', process.env.DB_CA_FILE || undefined),
});
const run = async (sql: string, params: unknown[]) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.platform', 'on', true)");
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};
const askPassword = async (email: string) => {
  const password = newPasswordSchema.parse(await readHidden('Password (not shown): '));
  if (passwordMatchesEmail(password, email))
    throw new Error('The password must not be the email address');
  return new PasswordHasher().hash(password);
};

try {
  if (command === 'list') {
    const { rows } = await run(
      `SELECT email, display_name, status, last_sign_in_at
         FROM matrimony.platform_operators ORDER BY created_at`,
      [],
    );
    console.table(rows);
  } else {
    const email = emailSchema.parse(values.email);
    if (command === 'add') {
      const name = z.string().trim().min(1).max(80).parse(values.name);
      await run(
        `INSERT INTO matrimony.platform_operators (email, display_name, password_hash) VALUES ($1, $2, $3)`,
        [email, name, await askPassword(email)],
      );
      console.log('Added.');
    } else {
      const changes = {
        password: 'password_hash = $2, password_changed_at = now()',
        disable: "status = 'disabled'",
        enable: "status = 'active'",
      }[command];
      const { rowCount } = await run(
        `UPDATE matrimony.platform_operators SET ${changes} WHERE email = $1`,
        command === 'password' ? [email, await askPassword(email)] : [email],
      );
      if (!rowCount) throw new Error('No such person');
      console.log('Done.');
    }
  }
} finally {
  await pool.end();
}
