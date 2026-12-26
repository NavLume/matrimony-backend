# Talk to us: form first, then adviser or WhatsApp (owner decision, 19 December 2026)

Status: implemented and locally verified (unit, HTTP and real-PostgreSQL tests; website browser tests against the stand-in
backend). Not committed, not deployed. Earlier history of the flow: PROJECT.md, "Talk to an adviser" (21 November 2026
onwards).

## Outcome

A visitor on **Talk to us** (`/talk-to-us`) books a private consultation in one short form and then talks to the agency
at once, by phone or on WhatsApp, while the agency keeps a lead with its origin for every visitor.

Acceptance:

1. The card opens directly on the form: name, mobile number, email (optional; required abroad), where they heard of us
   (optional). There is no "Which office is near you?" question. A branch page link (`?office=N`) may still attach its
   office silently.
2. With text messages **on** (an SMS provider set up on the server), the visitor confirms a 6-digit code before the
   enquiry is confirmed. With text messages **off** (today), submitting the form saves the enquiry unverified and goes
   straight to the next step. If a code cannot be sent (provider down, number not textable), the enquiry is saved
   unverified instead; a visitor is never left without a way forward.
3. Only after the enquiry is saved are two options shown:
   - **Talk to an adviser**: the default adviser number. On a phone it opens the dialler (`tel:`); on a computer the
     number is shown large, with a copy button and the `tel:` link.
   - **Talk on WhatsApp**: opens `https://wa.me/<number>?text=...` in a new tab with a prefilled message that carries the
     reference (WhatsApp app on phones, WhatsApp Web on computers).
   The option picked (the latest one) is recorded on the enquiry and shown on the staff Enquiries page.
4. The admin sets one **default adviser phone number** and one **website WhatsApp number** (Settings, Website
   enquiries). There was no site-wide WhatsApp number before; both are new.
5. **Privacy rule:** neither number appears in any public page or public API before the visitor has submitted the form.
   A number that is not set hides its option, and the visitor is told an adviser will call them.

## Contract (docs/api/openapi.yaml)

| Endpoint | Change |
|---|---|
| `POST /api/v1/public/consultations/code` (the form) | 202 `{status: code_sent, resendAfter, expiresIn}` when codes are on (no number). 201 `{status: saved, ...ConsultationResult}` when codes are off or the code could not be sent. `Cache-Control: no-store`. Turnstile as before. |
| `POST /api/v1/public/consultations/unverified` ("no code? call me") | Now 201 `ConsultationResult` (was 202 with nothing). Now needs the Turnstile header (the answer carries the numbers). |
| `POST /api/v1/public/consultations` (code check) | Unchanged input; answer is the new `ConsultationResult`. |
| `POST /api/v1/public/consultations/{reference}/actions` | New `action: adviser`. `call` and `whatsapp` also record the option picked. Works with the ticket of an unverified enquiry too. |
| `GET/PUT /api/v1/admin/settings` | `leads.adviserPhone`, `leads.whatsappPhone` (string or null; empty string clears; left out keeps). |
| `GET /api/v1/staff/leads` | `chosenOption` (`adviser`, `whatsapp`, null), `optionChosenAt`. |

`ConsultationResult` is now `{reference, adviserPhone, whatsappPhone, ticket, verified, returning, callbackRequested,
visitRequested}`. `officePhone` (the branch or public contact number) was removed: the website was its only reader.

"Codes on" means the server has an SMS sender (`SMS_DRIVER` set up), the same knowledge `/auth/methods` reports as
`phone`. A visitor abroad is also not sent an email code while codes are off (one rule for everyone).

## Data

- Migration `104_lead_chosen_option.sql` (additive): `website_leads.chosen_option` (`adviser` | `whatsapp`) and
  `option_chosen_at`, set together (check `website_leads_chosen_option_time`); runtime may update both. `office` is
  unchanged (it was already nullable).
- The two numbers live in the agency's private `settings` JSON (`leads.adviserPhone`, `leads.whatsappPhone`, E.164),
  read leniently (a stored value that no longer reads as a number is null). They are never in `public_config`.
- Event `lead.option_chosen` when the pick is new or changes.

## Failure and abuse behaviour

- The unverified enquiry is a call request: staff are told (`lead.callback`) and the follow-up time limit applies.
- An open enquiry for the same number is reused. The unverified answer never says whether the number asked before
  (`returning` is false). Its ticket replaces the enquiry's ticket only while the enquiry is unverified, so an unproved
  request cannot take the next step away from a visitor who proved the number.
- **For the security reviewer:** someone who types another person's number gets that person's open enquiry's reference
  and, while it is unverified, a ticket that can record an option or "for whom" on it. With text messages off nothing is
  ever proved, so this is inherent to taking unverified leads; the reference alone lets nobody read the enquiry (staff
  look it up). Rate limits (300 per 10 minutes per address since 26 December 2026; wide because a wedding fair or a mobile network shares one address) and Turnstile on both saving routes limit scraping of
  the numbers and junk leads.
- The numbers are returned with `Cache-Control: no-store`.

## Evidence

- `test/consultation.test.ts`: settings (hotline, landline, abroad, clear, keep, lenient read), numbers only from
  settings (never public or branch numbers), unverified enquiry with reference/ticket/numbers, branch office attached,
  proved ticket kept, codes off/on/send failure/rate limit in the process, option picked (latest, events on change).
- `test/consultation-http.test.ts`: 201 vs 202 bodies and `no-store`, no number in a 202, no office required,
  Turnstile and origin on the form and the unverified route, `adviser` action accepted, unknown action refused.
- `test/integration/consultations.test.ts` (real PostgreSQL): settings saved privately and absent from `public_config`;
  lead without office; option picked recorded and listed for staff; check constraints; proved ticket kept; codes off
  and on end to end; numbers not set; tenant isolation.

## Not done

- The client and agent mobile apps do not use these endpoints (no change needed).
- The "how it works" animation on the page still shows a code step (decorative; text messages are off today).
