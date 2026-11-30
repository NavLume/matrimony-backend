-- Two owner decisions of 30 November 2026.
--
-- 1. Each agent belongs to one office (branch). The admin sets it on the Staff page. A client's office is the office of
--    the agent who looks after them, so the member's Call sheet names that office and uses its number and hours. The
--    branches themselves live in public_config.branches; the account keeps the branch's stable slug (an office page's
--    address never changes, see bo/branch-slug.ts). A slug that no longer matches a branch is simply ignored.
ALTER TABLE matrimony.accounts
    ADD COLUMN branch_slug text
        CHECK (branch_slug IS NULL OR (char_length(branch_slug) <= 60 AND branch_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'));
GRANT UPDATE (branch_slug) ON matrimony.accounts TO matrimony_runtime;

-- 2. The member's welcome screens are shown once per account, not once per device (member UX spec gap G6).
ALTER TABLE matrimony.accounts ADD COLUMN welcome_seen_at timestamptz;
GRANT UPDATE (welcome_seen_at) ON matrimony.accounts TO matrimony_runtime;
