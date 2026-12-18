# Match payment flow

Agreed with the owner on 16 December 2026, after Shammo Bhai's discussion. Built in three steps; each is pushed only
with the owner's say.

## Outcome

Client A (Agent A) and client B (Agent B) have an accepted proposal. Agent A presses Match. A dialog shows, for each
side, what that client still owes before the match (for example the second instalment, the success fee) and whether
that side is ready. Each agent settles their own side:

- **take now**: the before-match instalments are opened for payment and must be paid;
- **take together**: the remaining instalments are combined into one ("Second instalment and success fee", name
  editable, total calculated) and taken before the match;
- **take later**: a date and a note for the admin; the admin approves (the date becomes the due date) or declines (the
  side goes back to pending, with the reason shown). An admin choosing it needs no approval.

When both sides are ready the match is recorded automatically. After-match instalments are opened at the match. Both
agents and both clients are told.

## Rules

- Each instalment is **before** or **after** the match (step 1). The first instalment is always before (it opens the
  search). A side with nothing owed before the match is ready at once.
- Agent B is notified when Agent A starts; side B is read-only for Agent A. The same agent may handle both sides; an
  admin may handle any side. The old `MATCH_NEEDS_ADMIN` limit goes away.
- A match may still be recorded with money owed (a warning is shown).
- One side ready and the other silent for 3 days: the request shows on the admin Agenda.

## Step 1: before or after the match, and combining (built 16 December 2026)

- Migration `098_instalment_before_match.sql`: `fee_instalments.before_match` (default false, first instalments set
  true), check `fee_instalments_first_before_match` (position 1 is always before), runtime may update the column.
- `PUT /staff/clients/{profileId}/instalments` takes an optional `beforeMatch` per instalment. Left out, a kept
  instalment keeps its answer and a new one is after (older apps keep working). `Instalment.beforeMatch` is returned.
- Combining is done in the fee editor (website): ticked instalments that can still change (never the first, never one
  at or before a reported or paid one) become one new instalment in the place of the first; amounts added, earliest
  due date, before the match when any was. The save removes the old ones (an open window is closed) and adds the new
  one through the existing plan save, so the server rules (locked instalments, totals) are unchanged.
- Tests: `test/payment-service.test.ts` (the first is always before, a kept one keeps its answer, a merged part),
  `test/payment-http.test.ts` (a non-boolean is 400), `test/integration/instalments.test.ts` (stored, and the
  database refuses a first instalment that is after).

## Step 2: the two-sided match request (built 16 December 2026, in review)

- **Data:** migration `099_match_requests.sql`. `match_requests` (one open per proposal, unique partial index
  `match_requests_one_open`; status open, matched or cancelled; note; story draft; the match it became) and
  `match_request_sides` (one per client: the "take later" date, note, state pending/approved/declined, who asked,
  who decided, the decline reason). Checks tie the columns together; RLS per agency; the runtime role may only
  insert and update the listed columns.
- **Rules** (`bo/match-request.ts` `sideState`): a side is ready when nothing before the match is unpaid (a claim is
  not money yet), or an approved "take later". Pending and declined "later" are their own states. Money after the
  match never blocks.
- **Service** (`service/match-request-service.ts`): start (admin or the agent of either client; 409
  `MATCH_REQUEST_OPEN`), note/story update, cancel, ask later (the side's agent or an admin, 403
  `MATCH_SIDE_NOT_YOURS`, 409 `NOTHING_OWED_BEFORE_MATCH`; an admin's is approved at once), withdraw, decide (admin
  only, 409 `NOTHING_TO_DECIDE`, a decline needs a reason). Approval sets the date as the due date of the unpaid
  before-match instalments. Every write locks the proposal and both profiles in a fixed order.
- **Automatic recording:** whenever a side may have become ready (start, an approval, a confirmed payment through
  `PaymentService.onPaid` after its own transaction, and the five-minute round `settleAll`), the match is recorded
  with `recordMatch` (shared with the old direct route) in the name of whoever started the request; every instalment
  not yet asked for is opened. A request whose pair can no longer be matched (a profile paused) stays open.
- **Told:** the other side's agent (or every admin) on start, admins on an agent's "later", the side's agent on a
  decision, both agents on the match (notification kinds `match_requested`, `match_later_requested`,
  `match_later_decided`, `match_recorded`); the clients through the existing match lines. Events
  `match.requested`, `match.request_cancelled`, `match.later_asked`, `match.later_decided`.
- **Endpoints:** `/api/v1/staff/connections/{connectionId}/match-request` GET/POST/PUT, `/cancel`,
  `/sides/{profileId}/later`, `/later/withdraw`, `/later/decide`; optional `?for=` puts that client's side first.
  `StaffConnection.matchRequestOpen`.
- **Website:** `features/matched/match-request-dialog.tsx` replaces the old Mark as matched dialog on a client's
  Proposals tab (button "Match", or "Match request open"). Two sides side by side on a computer and stacked on a
  phone, own side first; each with a status chip, money before and after the match, its instalments with Open,
  "Take together" (joins the remaining parts into "দ্বিতীয় কিস্তি ও সাকসেস ফি" and opens it) and "Take later"
  (date and note); an admin approves or declines with a reason. Note and story folded; the footer button follows the
  state. The old direct route stays for the agent app; `MATCH_NEEDS_ADMIN` is not used by the new flow.
- **Tests:** `test/match-request-service.test.ts` (13: sideState, schemas, start, permissions, later, decline,
  admin later, payment settles, paused pair, cancel, no agent), `test/match-request-http.test.ts` (4),
  `test/integration/match-requests.test.ts` (real PostgreSQL: start, unique open index, decline reason check, RLS,
  a confirmed payment records the match and opens the rest); website `match-request-logic.test.ts`.

## Step 3: agenda, "one side ready", combined name (built 16 December 2026, in review)

- Agenda (`GET /staff/attention`, `bo/attention.ts`, `attention-repository.ts`): `match_later_pending` lists a waiting
  "take it later" on admins' agendas at once (agents never); `match_side_silent` lists an open request where the
  other side is ready and this client's is not, `MATCH_SILENT_DAYS` (3) after it started, for that client's agent and
  admins. A side waiting for the admin's decision is not silent. Readiness in SQL mirrors `sideState`.
- "One side ready" (migration `100_match_side_ready_notice.sql`, `match_request_sides.ready_notified_at`): when one
  side becomes ready while the other is not, the other side's agent (every admin when none) gets inbox kind
  `match_side_ready` once. Ready at the start is only noted (the request line said it). Taking a "later" back clears
  the note. The person who made it ready is not told.
- Website: a "Match requests waiting" card on the Agenda board; the combined instalment's name is editable before
  "Take together" (default "দ্বিতীয় কিস্তি ও সাকসেস ফি").

## Step 4: ask as you go (18 December 2026, not pushed)

The owner replaced the up-front instalment plan with payment asks (`docs/features/payment-asks.md`). For this flow:

- "Take together" (combining) and "take later" are retired. `POST .../sides/{profileId}/later` gives 409
  `TAKE_LATER_RETIRED`; a "later" made before can still be withdrawn or decided.
- Recording a match opens nothing and sets no fee; `MarkMatchedInput.fees` is ignored (ids still checked). An ask made
  after the match is stage `success` with `beforeMatch` false.
- A side is ready when every ask made before the match is paid (`sideState` unchanged). `MatchSideInstalment.status`
  has no `not_open`.
- Migration 103 drops the check `fee_instalments_first_before_match` from step 1.

## Not built yet

The agent and client apps; retiring the old direct match route.
