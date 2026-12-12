import type { Database } from '../config/database.js';
import type {
  AccountDeletionRepository,
  StaffDeletionRequest,
} from '../raw/repository/account-deletion-repository.js';

export class AccountDeletionDbService {
  constructor(
    private readonly db: Database,
    private readonly repository: AccountDeletionRepository,
  ) {}
  account(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) => this.repository.account(tx, agencyId, accountId));
  }
  /** Adds the waiting request and tells the reviewers, in one transaction. Null when one is already waiting. */
  createRequest(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, async (tx) => {
      const id = await this.repository.createRequest(tx, agencyId, accountId);
      if (!id) return null;
      const reviewers = await this.repository.reviewers(tx, agencyId, accountId);
      const request = await this.repository.lockOne(tx, agencyId, id);
      for (const reviewer of reviewers)
        await this.repository.notify(tx, agencyId, reviewer, 'account.deletion_requested', {
          what: request?.memberCode ?? '',
          ...(request?.profileId ? { forProfileId: request.profileId } : {}),
        });
      return id;
    });
  }
  latestOwn(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.latestOwn(tx, agencyId, accountId),
    );
  }
  cancelOwn(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.cancelOwn(tx, agencyId, accountId),
    );
  }
  list(agencyId: string, state: 'pending' | 'decided', agentId: string | null) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.list(tx, agencyId, state, agentId),
    );
  }
  /**
   * Approves or declines a waiting request in one transaction. Approving starts the 14-day deletion (migration 027).
   * `mayDecide` is the caller's scope rule; a request outside it reads as not found.
   */
  decide(
    agencyId: string,
    requestId: string,
    mayDecide: (request: StaffDeletionRequest) => boolean,
    decision: { by: string; approve: boolean; reason: string | null },
  ) {
    return this.db.transaction(agencyId, async (tx) => {
      const request = await this.repository.lockOne(tx, agencyId, requestId);
      if (!request || !mayDecide(request)) return { outcome: 'not_found' as const };
      if (request.status !== 'pending') return { outcome: 'not_pending' as const };
      if (decision.approve) {
        const scheduled = await this.repository.request(tx, agencyId, request.accountId);
        if (!scheduled) return { outcome: 'not_possible' as const };
        await this.repository.decide(tx, agencyId, requestId, 'approved', decision.by, null);
        return { outcome: 'approved' as const, request, scheduled };
      }
      await this.repository.decide(
        tx,
        agencyId,
        requestId,
        'declined',
        decision.by,
        decision.reason,
      );
      await this.repository.notify(tx, agencyId, request.accountId, 'client.update', {
        what: 'deletion_declined',
      });
      return { outcome: 'declined' as const, request };
    });
  }
  request(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) => this.repository.request(tx, agencyId, accountId));
  }
  cancel(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) => this.repository.cancel(tx, agencyId, accountId));
  }
  scheduleClient(agencyId: string, profileId: string, actorId: string, reason: string) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.scheduleClient(tx, agencyId, profileId, actorId, reason),
    );
  }
  cancelClient(agencyId: string, profileId: string) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.cancelClient(tx, agencyId, profileId),
    );
  }
  eraseDueClients(agencyId: string, before: Date, limit: number) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.eraseDueClients(tx, agencyId, before, limit),
    );
  }
  eraseDue(agencyId: string, before: Date, limit: number) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.eraseDue(tx, agencyId, before, limit),
    );
  }
}
