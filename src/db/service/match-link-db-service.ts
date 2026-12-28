import type { WorkflowEvent } from '../../bo/event.js';
import type { Database, Transaction } from '../config/database.js';
import type { EventRepository } from '../raw/repository/event-repository.js';
import type { MatchLinkRepository } from '../raw/repository/match-link-repository.js';
import type { TrialRepository } from '../raw/repository/trial-repository.js';

/** A repository method without its leading transaction argument. */
type Bound<F> = F extends (tx: Transaction, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;
type Bind<T> = { [K in keyof T]: Bound<T[K]> };

/** Everything a match link may do, bound to one open transaction. */
export interface MatchLinkUnit
  extends Bind<MatchLinkRepository>, Pick<Bind<TrialRepository>, 'details' | 'photoKey'> {
  appendEvent(event: WorkflowEvent): Promise<void>;
}

export class MatchLinkDbService {
  constructor(
    private readonly db: Database,
    private readonly links: MatchLinkRepository,
    private readonly trials: TrialRepository,
    private readonly events: EventRepository,
  ) {}

  inTransaction<T>(agencyId: string, work: (unit: MatchLinkUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(agencyId, (tx) => work(this.unit(tx)));
  }

  private unit(tx: Transaction): MatchLinkUnit {
    const repo = this.links;
    return {
      list: (...a) => repo.list(tx, ...a),
      one: (...a) => repo.one(tx, ...a),
      insert: (...a) => repo.insert(tx, ...a),
      close: (...a) => repo.close(tx, ...a),
      forgetOld: (...a) => repo.forgetOld(tx, ...a),
      lockByToken: (...a) => repo.lockByToken(tx, ...a),
      markOpened: (...a) => repo.markOpened(tx, ...a),
      countOpening: (...a) => repo.countOpening(tx, ...a),
      saveAnswers: (...a) => repo.saveAnswers(tx, ...a),
      fits: (...a) => repo.fits(tx, ...a),
      stillShown: (...a) => repo.stillShown(tx, ...a),
      details: (...a) => this.trials.details(tx, ...a),
      photoKey: (...a) => this.trials.photoKey(tx, ...a),
      appendEvent: (event) => this.events.append(tx, event),
    };
  }
}
