# Membership packages

Owner decisions of 21 December 2026. A package is a **template that shows a family what the agency gives them**. It
does not change the flow: the fee, the payment asks, readiness, matching and the biodata work exactly as before, and
everything is still agreed with the agent.

## Outcome

- The admin keeps the agency's packages: name, badge, a one-line summary, the services each adds, whether it includes
  everything in the package before it, a duration in months, which flower picture it uses, shown or hidden, and order.
- The public site shows the visible packages (no prices, no biodata counts).
- An agent who looks after a client, or an admin, gives the client a package, changes it (an upgrade) or takes it away
  (a client may have none: a fee agreed their own way).
- The client sees "Your package" with its services and, once started, its end date.

## Rules

- **The period starts the day the total fee is set.** A package given before the fee waits; the first save of the
  total fee starts it. A package given when a fee already exists starts at once. Changing the fee later does not move
  it.
- **End date** = start + duration months; a package with no duration never ends.
- **Ending does not stop anything.** 14 days before the end, and again on the end date, the agent (every admin when the
  client has none) and the client get one inbox line each. Matching, payments and proposals go on.
- **A change is a new record.** The old one is ended (`changed` or `removed`) and kept for history. The new package
  starts at once when a fee exists (its own full duration), otherwise with the first fee.
- **What was promised does not move.** Giving a package stores a copy (name, badge, summary, picture, every service
  including those of the packages before it). Later edits to the package do not change what a client was given.
- Removing a package from the list hides it everywhere; clients who have it keep their copy.

## Contract

| Route | Who |
| --- | --- |
| `GET /public/packages` | anyone (visible packages) |
| `GET/POST /admin/packages`, `PUT/DELETE /admin/packages/{id}`, `PUT /admin/packages/order` | admin |
| `GET/PUT/DELETE /staff/clients/{profileId}/package` | admin, or the client's agent |
| `GET /me/package` | member |

Errors: 404 `PACKAGE_NOT_FOUND`, 404 `PROFILE_NOT_FOUND`, 409 `PACKAGE_ALREADY_GIVEN` (the same package is current),
409 `NO_PACKAGE` (nothing to take away), 400 `ORDER_MISMATCH`.

## Data

Migration `106_membership_packages.sql`: `membership_packages` (texts as `{bn, en}` JSON; never deleted, `removed_at`)
and `client_packages` (one current row per profile, enforced by a unique partial index; the copy in `snapshot`). The
four packages of the website (Basic, Standard, Premium, Elite) are added for every agency.

Events: `package.created|updated|removed|reordered` (activity group site), `client_package.assigned|ended|ending_soon|expired`
(group payments). Inbox: owner lines `package_assigned`, `package_ending`, `package_ended`; staff kinds
`package_ending`, `package_ended` (`what` = member code).
