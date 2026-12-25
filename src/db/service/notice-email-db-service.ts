import type { NoticeKind } from '../../bo/notice-email.js';
import type { Database } from '../config/database.js';
import type { NoticeEmailRepository } from '../raw/repository/notice-email-repository.js';

/** Each step is its own short transaction: no database connection is held while an email is being sent. */
export class NoticeEmailDbService {
  constructor(
    private readonly db: Database,
    private readonly repository: NoticeEmailRepository,
  ) {}

  waiting(agencyId: string, limit: number) {
    return this.db.transaction(agencyId, (tx) => this.repository.waiting(tx, agencyId, limit));
  }

  sentToday(agencyId: string) {
    return this.db.transaction(agencyId, (tx) => this.repository.sentToday(tx, agencyId));
  }

  claim(agencyId: string, accountId: string) {
    return this.db.transaction(agencyId, (tx) => this.repository.claim(tx, agencyId, accountId));
  }

  sent(agencyId: string, accountId: string, kinds: readonly NoticeKind[]) {
    return this.db.transaction(agencyId, (tx) =>
      this.repository.log(tx, agencyId, accountId, kinds, 'sent'),
    );
  }

  failed(
    agencyId: string,
    accountId: string,
    kinds: readonly NoticeKind[],
    ids: readonly string[],
  ) {
    return this.db.transaction(agencyId, async (tx) => {
      await this.repository.release(tx, agencyId, ids);
      await this.repository.log(tx, agencyId, accountId, kinds, 'failed');
    });
  }
}
