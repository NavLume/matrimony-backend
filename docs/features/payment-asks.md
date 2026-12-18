# Payment asks ("ask as you go")

Decided by the owner on 18 December 2026. Built the same day; not pushed. Replaces the up-front instalment plan
(flexible instalments, 7 December 2026) in the staff flow.

## Problem

Staff had to type the whole fee as a plan of instalments at the start: the parts had to add up to the total, later
parts waited as `not_open` until staff opened them, parts could be combined, a side could "take later", and the
success fee was set when the match was recorded. In practice staff agree a total with the family and then ask for
money in pieces as the work goes on; they do not know the pieces at the start. The plan editor was the hardest screen
in the staff app and the money rules were spread over four routes.

## Alternatives

1. **Keep the plan, relax the must-add-up rule.** Least change, but staff would still pre-type parts they do not know
   and open them one by one; the `not_open` state stays.
2. **A new `payment_asks` table.** Clean names, but claims, receipts, office payments, the agenda (`instalment_due`),
   the owner inbox, readiness, reports and the match request all read `fee_instalments` and `payment_requests`; every
   one of them would move. Large change to money code for no behaviour gain.
3. **Chosen: an ask is an instalment row that is always open.** Each ask is a `fee_instalments` row plus its
   `payment_requests` window, written in one transaction. Nothing else reads a different table; only the staff writes
   change. `not_open` simply stops existing.

## Rules

- **Total fee.** Saved on its own (`PUT total-fee`, or the older `PUT agreements/total`), whole taka 1..100000000. Not
  derived from asks. May change later but never below what is reported or paid (`TOTAL_BELOW_PAID`) and never below
  what is asked for (`TOTAL_BELOW_ASKED`), so "not asked yet" is never negative. Both carry `details.minimum`.
- **Asks.** Name (trimmed, 1..60, no control characters), amount (1..100000000), optional due date. A total must be
  set first (`TOTAL_FEE_NOT_SET`). Amount at most `remaining` = total - asked (`ASK_OVER_REMAINING`,
  `details.remaining`). At most 20 live asks (`PAYMENT_ASK_LIMIT`). An ask is open for payment at once.
- **Asked** = live windows (open, claimed, confirmed) plus older payments recorded without a window and not voided.
- **Change / cancel.** Only while open. Once the client reported paying (claimed) or it is paid, it is locked
  (`PAYMENT_ASK_LOCKED`). Change replaces name, amount, due date; a changed amount also changes the open window's
  amount. The first ask cannot be cancelled while later asks exist (`FIRST_ASK_HAS_LATER`), because it is the
  registration fee that starts the search. A cancel closes the window (reason `ask_cancelled`), removes the ask and
  renumbers the rest.
- **Stage.** A new ask is `registration` when the client has no live registration ask and no recorded match;
  otherwise `success`. So the first ask starts the search when paid (readiness `FEE_PAID` is unchanged), and an ask
  made after the match is a success fee.
- **beforeMatch** is set by the server: true when the client has no standing match (`couple_matches.undone_at IS
  NULL`) at the time of the ask. Sending it is a 400.
- **Derived agreements.** Readiness, the journey, the client step and reports still read `client_agreements`. They are
  kept in step on every total/ask write: `total` = the staff total; `registration` = the first ask's amount;
  `success` = total - registration, or the whole total when there are only success asks. A row is deleted only when
  an ask was cancelled or refunded (the new `DELETE` grant).
- **Office payment** is unchanged: record the cash against the ask's `requestId` with the ask's amount.
- **Refunds.** Reversing a payment as a refund removes its ask (the money may be asked for again); a plain reversal
  reopens it, as before.

## Contract

`docs/api/openapi.yaml`, tag Payments:

| Method | Path (under `/api/v1/staff/clients/{profileId}`) | Body | Success | Errors |
| --- | --- | --- | --- | --- |
| PUT | `/total-fee` | `{amount}` | 200 ledger | 400, 403, 404 `PROFILE_NOT_FOUND`, 409 `TOTAL_BELOW_PAID` / `TOTAL_BELOW_ASKED` |
| POST | `/payment-asks` | `{name, amount, dueOn?}` | 201 ledger | 400, 403, 404, 409 `TOTAL_FEE_NOT_SET` / `ASK_OVER_REMAINING` / `PAYMENT_ASK_LIMIT`, 503 `PAYMENT_REFERENCE_UNAVAILABLE` |
| PUT | `/payment-asks/{askId}` | `{name, amount, dueOn?}` | 200 ledger | 400, 403, 404 `PAYMENT_ASK_NOT_FOUND`, 409 `PAYMENT_ASK_LOCKED` / `ASK_OVER_REMAINING` |
| POST | `/payment-asks/{askId}/cancel` | none | 200 ledger | 403, 404, 409 `PAYMENT_ASK_LOCKED` / `FIRST_ASK_HAS_LATER` |

Retired (staff get 409 `USE_PAYMENT_ASKS`, nothing written; others 403): `PUT /fee-plan`, `PUT /instalments`,
`POST /instalments/{id}/open`; `PUT /agreements/registration|success`. `PUT /agreements/total` = `PUT /total-fee`
(0 is now 400). Match request "take later" gives 409 `TAKE_LATER_RETIRED`; `MarkMatchedInput.fees` is ignored.

Both ledgers (staff and member) gain `fee` (`FeeSummary`: total, paid, waiting, notAskedYet, asked, locked) and `asks`
(`PaymentAsk[]`); `instalments` remains as the same asks in the older shape. No status `not_open` anywhere.

Inbox (owner `client_update` lines): a new ask is `payment_requested` (amount, ask name); a change or cancel is
`payment_plan_changed`; a changed total is `agreement_set`. The agenda's `instalment_due` is unchanged (it lists open
windows with a due date).

## Match request

The two-sided match request is kept. A side is ready when nothing asked before the match is unpaid (`sideState`
unchanged). With no up-front plan, "owed before the match" is just the asks made before the match and not yet paid;
staff who want money before the match ask for it before pressing Match. Removed: combining ("take together", a
website-only plan save), "take later" (new requests refused; pending or approved ones made earlier can still be
decided or withdrawn so no request is stuck), opening the remaining instalments at the match, and the success fee in
the match dialog (`fees`). Recording a match writes no money. A client with an old two-part plan whose success
agreement has no window still gets that window once at the match (the legacy `wantsSuccessRequest` path), so dummy data
created before this change does not lose its success fee.

## Data

Migration `103_payment_asks.sql` (additive, safe on existing rows):

- drops check `fee_instalments_first_before_match` (the first ask after a match is not before it);
- marks `removed_at` on live instalments that have no live window (the old `not_open` parts), then renumbers the rest
  per profile (row level security is lifted for the statement and restored);
- grants the runtime role `DELETE` on `client_agreements` (row level security per agency still applies).

No column is dropped. `fee_instalments.before_match` and `position` keep their meaning.

## Failure and concurrency

Every write locks the client's profile row first, then reads the asks, so two staff asking at once are serialised: the
second sees the first's ask and is refused with `ASK_OVER_REMAINING` if it no longer fits (integration test). Change
and cancel update the window only `WHERE status = 'open'`, so a client report that lands between the read and the
write makes the call fail with `PAYMENT_ASK_LOCKED` instead of changing reported money. A payment reference that cannot
be reserved rolls back the whole ask (503).

## The old agent app

`mobile-agent` is not updated. It sees: the ledger reads fine (extra fields ignored; `instalments` never contains
`not_open`, so its "Open" button never shows); saving a plan, opening an instalment or the fee plan gives 409
`USE_PAYMENT_ASKS`, which the app shows as its generic error; setting the total through `agreements/total` works;
`fees` in the old direct match route are ignored; office payments, reversals, receipts and claims are unchanged. Asks
must be made on the website until the app is ported.

## Tests

- `test/payment-ask.test.ts` (bo, 10).
- `test/payment-service.test.ts`, `test/payment-http.test.ts`, `test/match-request-service.test.ts`,
  `test/couple-match-service.test.ts` (rewritten for asks; retired routes and take-later asserted).
- Real PostgreSQL: `test/integration/payment-asks.test.ts` (was `instalments.test.ts`), `payment-foundation`
  (concurrent asks), `payment-rules` (legacy success window, total rules), `match-requests`, `journey-state`,
  `story-answer`.

## Rollout

Backend first (this change); the website moves to the new routes next; the apps after the website is final. Apply
migration 103 on the server only with the owner's say.
