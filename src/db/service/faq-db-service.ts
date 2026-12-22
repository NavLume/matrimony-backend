import type { WorkflowEvent } from '../../bo/event.js';
import type { Database, Transaction } from '../config/database.js';
import type { EventRepository } from '../raw/repository/event-repository.js';
import type { FaqRepository } from '../raw/repository/faq-repository.js';

type Bound<F> = F extends (tx: Transaction, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;
type FaqRepositoryBound = { [K in keyof FaqRepository]: Bound<FaqRepository[K]> };

/** Everything the FAQ may do, bound to one open transaction, so a change and its event are kept together. */
export type FaqUnit = FaqRepositoryBound & {
  appendEvent(event: WorkflowEvent): Promise<void>;
};

export class FaqDbService {
  constructor(
    private readonly db: Database,
    private readonly repository: FaqRepository,
    private readonly events: EventRepository,
  ) {}

  inTransaction<T>(agencyId: string, work: (unit: FaqUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(agencyId, (tx) => work(this.unit(tx)));
  }

  private unit(tx: Transaction): FaqUnit {
    const repo = this.repository;
    return {
      topics: (...a) => repo.topics(tx, ...a),
      insertTopic: (...a) => repo.insertTopic(tx, ...a),
      updateTopic: (...a) => repo.updateTopic(tx, ...a),
      removeTopic: (...a) => repo.removeTopic(tx, ...a),
      setTopicPosition: (...a) => repo.setTopicPosition(tx, ...a),
      lockTopic: (...a) => repo.lockTopic(tx, ...a),
      itemTopic: (...a) => repo.itemTopic(tx, ...a),
      lastItemPosition: (...a) => repo.lastItemPosition(tx, ...a),
      insertItem: (...a) => repo.insertItem(tx, ...a),
      updateItem: (...a) => repo.updateItem(tx, ...a),
      removeItem: (...a) => repo.removeItem(tx, ...a),
      setItemPosition: (...a) => repo.setItemPosition(tx, ...a),
      appendEvent: (event) => this.events.append(tx, event),
    };
  }
}
