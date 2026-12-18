-- Talk to us, reworked (owner decision, 19 December 2026; docs/features/talk-to-an-adviser.md).
--
-- The form now comes first (name, mobile, email, where they heard of us; no office question) and the lead is saved
-- before anything else. Only then does the visitor see two options: talk to an adviser (the agency's default adviser
-- number) or talk on WhatsApp (the agency's website WhatsApp number). This records which of the two they picked.
--
-- Additive and safe on existing rows: two new empty columns. `office` stays as it is (nullable; a branch page link
-- may still attach one). The two numbers live in the agency's private settings JSON, so no schema change is needed
-- for them.

ALTER TABLE matrimony.website_leads
    -- The option the visitor picked after the lead was saved, the latest one when they tried both.
    ADD COLUMN chosen_option text CHECK (chosen_option IS NULL OR chosen_option IN ('adviser', 'whatsapp')),
    ADD COLUMN option_chosen_at timestamptz,
    ADD CONSTRAINT website_leads_chosen_option_time
        CHECK ((chosen_option IS NULL) = (option_chosen_at IS NULL));

GRANT UPDATE (chosen_option, option_chosen_at) ON matrimony.website_leads TO matrimony_runtime;
