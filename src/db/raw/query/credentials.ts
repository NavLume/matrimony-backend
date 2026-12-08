export const credentialQueries = {
  // $1 agency, $2 email (already lower-case). Any status, so the caller decides what each means.
  byEmail: `SELECT a.id, a.agency_id, a.role, a.display_name, a.email, a.status, a.locale, c.password_hash
 FROM matrimony.accounts a
 LEFT JOIN matrimony.account_credentials c ON c.agency_id = a.agency_id AND c.account_id = a.id
 WHERE a.agency_id = $1 AND a.email = $2`,
  // $1 agency, $2 phone (E.164). Any status. A number a code proved on the account comes first. Otherwise
  // the mobile number a member gave at registration (the contact number of the profile they own, owner
  // report 8 December 2026: someone who registered by email could not sign in with the number they gave),
  // only when exactly one member account has it, so a shared family number finds nobody. The number only
  // finds the account; the password still has to match.
  byPhone: `WITH proved AS (
   SELECT a.id FROM matrimony.accounts a
    WHERE a.agency_id = $1 AND a.phone_e164 = $2 AND a.phone_verified_at IS NOT NULL
 ), given AS (
   SELECT DISTINCT a.id FROM matrimony.profile_contacts pc
     JOIN matrimony.member_profiles p ON p.agency_id = pc.agency_id AND p.id = pc.profile_id
     JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.owner_account_id
    WHERE pc.agency_id = $1 AND pc.phone_e164 = $2 AND p.erased_at IS NULL
      AND a.role = 'member' AND a.erased_at IS NULL
 ), chosen AS (
   SELECT id FROM proved
   UNION ALL
   SELECT id FROM given
    WHERE NOT EXISTS (SELECT 1 FROM proved) AND (SELECT count(*) FROM given) = 1
 )
 SELECT a.id, a.agency_id, a.role, a.display_name, a.email, a.status, a.locale, c.password_hash
 FROM chosen ch
 JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = ch.id
 LEFT JOIN matrimony.account_credentials c ON c.agency_id = a.agency_id AND c.account_id = a.id
 LIMIT 1`,
  // $1 agency, $2 member ID (upper-case). The account that owns the profile with that ID, so only a
  // client who has a login of their own can use it. Any status.
  byMemberCode: `SELECT a.id, a.agency_id, a.role, a.display_name, a.email, a.status, a.locale, c.password_hash
 FROM matrimony.member_profiles p
 JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.owner_account_id
 LEFT JOIN matrimony.account_credentials c ON c.agency_id = a.agency_id AND c.account_id = a.id
 WHERE p.agency_id = $1 AND p.member_code = $2`,
  byId: `SELECT a.id, a.agency_id, a.role, a.display_name, a.email, a.status, a.locale, c.password_hash
 FROM matrimony.accounts a
 LEFT JOIN matrimony.account_credentials c ON c.agency_id = a.agency_id AND c.account_id = a.id
 WHERE a.agency_id = $1 AND a.id = $2`,
  // A reset sets the password whether or not the account had one. $1 agency, $2 account, $3 hash.
  setPassword: `INSERT INTO matrimony.account_credentials(agency_id, account_id, password_hash)
 VALUES ($1, $2, $3)
 ON CONFLICT (agency_id, account_id)
 DO UPDATE SET password_hash = EXCLUDED.password_hash, password_changed_at = now()`,
  // Upgrading an older hash after a correct sign-in. It only applies if the stored hash is still
  // the one that was checked, so it can never overwrite a password changed in the meantime.
  // $1 agency, $2 account, $3 new hash, $4 hash that was checked.
  rehash: `UPDATE matrimony.account_credentials SET password_hash = $3
 WHERE agency_id = $1 AND account_id = $2 AND password_hash = $4`,
};
