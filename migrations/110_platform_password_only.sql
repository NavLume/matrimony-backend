-- The platform owners sign in with their password only (owner's decision, 24 December 2026): no authenticator app.
ALTER TABLE matrimony.platform_operators DROP COLUMN totp_secret, DROP COLUMN totp_last_step;
