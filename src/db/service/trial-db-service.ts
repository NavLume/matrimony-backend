import type { WorkflowEvent } from '../../bo/event.js';
import type { JourneyStateFacts } from '../../bo/journey.js';
import type { ProfileRecord } from '../../bo/profile-state.js';
import type { Database, Transaction } from '../config/database.js';
import type { CandidateRepository } from '../raw/repository/candidate-repository.js';
import type { EventRepository } from '../raw/repository/event-repository.js';
import type { JourneyRepository } from '../raw/repository/journey-repository.js';
import type { TrialRepository } from '../raw/repository/trial-repository.js';

type Bound<F> = F extends (tx: Transaction, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;
type TrialBound = { [K in keyof TrialRepository]: Bound<TrialRepository[K]> };

/** What the trial may do, bound to one open transaction. */
export interface TrialUnit extends TrialBound {
  ownProfile(agencyId: string, accountId: string): Promise<{ id: string; status: string } | null>;
  /** The client with their preferences, locked, so two first reads cannot both fill the cards. */
  lockClient(agencyId: string, clientId: string): Promise<ProfileRecord | null>;
  fitPool(
    agencyId: string,
    ownId: string,
    ownGender: string,
    limit: number,
  ): Promise<ProfileRecord[]>;
  stateFacts(agencyId: string, profileId: string): Promise<JourneyStateFacts | null>;
  appendEvent(event: WorkflowEvent): Promise<void>;
}

export class TrialDbService {
  constructor(
    private readonly db: Database,
    private readonly trials: TrialRepository,
    private readonly candidates: CandidateRepository,
    private readonly journeys: JourneyRepository,
    private readonly events: EventRepository,
  ) {}

  inTransaction<T>(agencyId: string, work: (unit: TrialUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(agencyId, (tx) => work(this.unit(tx)));
  }

  private unit(tx: Transaction): TrialUnit {
    const repo = this.trials;
    return {
      pool: (...a) => repo.pool(tx, ...a),
      picks: (...a) => repo.picks(tx, ...a),
      setPick: (...a) => repo.setPick(tx, ...a),
      people: (...a) => repo.people(tx, ...a),
      details: (...a) => repo.details(tx, ...a),
      byCode: (...a) => repo.byCode(tx, ...a),
      viewer: (...a) => repo.viewer(tx, ...a),
      logViews: (...a) => repo.logViews(tx, ...a),
      viewedDays: (...a) => repo.viewedDays(tx, ...a),
      photoKey: (...a) => repo.photoKey(tx, ...a),
      releaseToClient: (...a) => repo.releaseToClient(tx, ...a),
      ownProfile: (agencyId, accountId) => this.candidates.ownProfile(tx, agencyId, accountId),
      lockClient: (agencyId, clientId) => this.candidates.lockClient(tx, agencyId, clientId),
      fitPool: (agencyId, ownId, gender, limit) =>
        this.candidates.fitPool(tx, agencyId, ownId, gender, limit),
      stateFacts: (agencyId, profileId) => this.journeys.stateFacts(tx, agencyId, profileId),
      appendEvent: (event) => this.events.append(tx, event),
    };
  }
}
