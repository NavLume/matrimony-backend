import type {
  CandidateItem,
  CandidateState,
  PassedItem,
  PassRequestRow,
  PassTarget,
  ProposalRow,
} from '../../bo/candidate.js';
import type { MatchingReadiness } from '../../bo/readiness.js';
import type { WorkflowEvent } from '../../bo/event.js';
import type { ProfileRecord } from '../../bo/profile-state.js';
import type { VisibleField } from '../../bo/release.js';
import type { Database, Transaction } from '../config/database.js';
import type { CandidateRepository } from '../raw/repository/candidate-repository.js';
import type { EventRepository } from '../raw/repository/event-repository.js';

/** What candidate lists may do, bound to one open transaction. */
export interface CandidateUnit {
  lockClient(agencyId: string, clientId: string): Promise<ProfileRecord | null>;
  readClient(agencyId: string, clientId: string): Promise<ProfileRecord | null>;
  pool(
    agencyId: string,
    clientId: string,
    clientGender: string,
    limit: number,
  ): Promise<ProfileRecord[]>;
  saveProposals(agencyId: string, clientId: string, rows: readonly ProposalRow[]): Promise<void>;
  list(
    agencyId: string,
    clientId: string,
    state: CandidateState,
    limit: number,
    today: Date,
  ): Promise<CandidateItem[]>;
  settings(
    agencyId: string,
    clientId: string,
  ): Promise<{ cap: number; visibleFields: VisibleField[]; allowCodeSearch: boolean } | null>;
  saveSettings(
    agencyId: string,
    clientId: string,
    input: { cap: number; visibleFields: readonly VisibleField[]; allowCodeSearch: boolean },
    accountId: string,
  ): Promise<void>;
  activeClients(agencyId: string): Promise<string[]>;
  claimJob(agencyId: string, name: string, now: Date, startOfDay: Date): Promise<boolean>;
  releasedCount(agencyId: string, clientId: string): Promise<number>;
  releasable(agencyId: string, clientId: string, ids: readonly string[]): Promise<string[]>;
  markReleased(
    agencyId: string,
    clientId: string,
    ids: readonly string[],
    accountId: string,
  ): Promise<string[]>;
  markRemoved(
    agencyId: string,
    clientId: string,
    ids: readonly string[],
    accountId: string,
  ): Promise<string[]>;
  ownProfile(agencyId: string, accountId: string): Promise<{ id: string; status: string } | null>;
  passTarget(agencyId: string, clientId: string, candidateId: string): Promise<PassTarget | null>;
  markPassRequested(
    agencyId: string,
    clientId: string,
    candidateId: string,
    reason: string | null,
  ): Promise<boolean>;
  clearPassRequest(agencyId: string, clientId: string, candidateId: string): Promise<boolean>;
  passRequests(agencyId: string, agentId: string | null): Promise<PassRequestRow[]>;
  passedOwn(agencyId: string, clientId: string): Promise<PassedItem[]>;
  markPassed(
    agencyId: string,
    clientId: string,
    candidateId: string,
    reason: string | null,
    accountId: string,
    byClient: boolean,
  ): Promise<void>;
  markUnpassed(
    agencyId: string,
    clientId: string,
    candidateId: string,
    accountId: string,
  ): Promise<boolean>;
  markSeen(agencyId: string, clientId: string, candidateId: string): Promise<void>;
  readiness(agencyId: string, clientId: string): Promise<MatchingReadiness>;
  setOverride(agencyId: string, clientId: string, accountId: string, reason: string): Promise<void>;
  appendEvent(event: WorkflowEvent): Promise<void>;
}

export class CandidateDbService {
  constructor(
    private readonly db: Database,
    private readonly repository: CandidateRepository,
    private readonly events: EventRepository,
  ) {}

  /** Runs `work` in one transaction for the agency; everything in it commits or none of it does. */
  inTransaction<T>(agencyId: string, work: (unit: CandidateUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(agencyId, (tx) => work(this.unit(tx)));
  }

  private unit(tx: Transaction): CandidateUnit {
    const repo = this.repository;
    return {
      lockClient: (agencyId, clientId) => repo.lockClient(tx, agencyId, clientId),
      readClient: (agencyId, clientId) => repo.readClient(tx, agencyId, clientId),
      pool: (agencyId, clientId, gender, limit) => repo.pool(tx, agencyId, clientId, gender, limit),
      saveProposals: (agencyId, clientId, rows) => repo.saveProposals(tx, agencyId, clientId, rows),
      list: (agencyId, clientId, state, limit, today) =>
        repo.list(tx, agencyId, clientId, state, limit, today),
      settings: (agencyId, clientId) => repo.settings(tx, agencyId, clientId),
      activeClients: (agencyId) => repo.activeClients(tx, agencyId),
      claimJob: (agencyId, name, now, startOfDay) =>
        repo.claimJob(tx, agencyId, name, now, startOfDay),
      saveSettings: (agencyId, clientId, input, accountId) =>
        repo.saveSettings(tx, agencyId, clientId, input, accountId),
      releasedCount: (agencyId, clientId) => repo.releasedCount(tx, agencyId, clientId),
      releasable: (agencyId, clientId, ids) => repo.releasable(tx, agencyId, clientId, ids),
      markReleased: (agencyId, clientId, ids, accountId) =>
        repo.markReleased(tx, agencyId, clientId, ids, accountId),
      markRemoved: (agencyId, clientId, ids, accountId) =>
        repo.markRemoved(tx, agencyId, clientId, ids, accountId),
      ownProfile: (agencyId, accountId) => repo.ownProfile(tx, agencyId, accountId),
      passTarget: (agencyId, clientId, candidateId) =>
        repo.passTarget(tx, agencyId, clientId, candidateId),
      markPassRequested: (agencyId, clientId, candidateId, reason) =>
        repo.markPassRequested(tx, agencyId, clientId, candidateId, reason),
      clearPassRequest: (agencyId, clientId, candidateId) =>
        repo.clearPassRequest(tx, agencyId, clientId, candidateId),
      passRequests: (agencyId, agentId) => repo.passRequests(tx, agencyId, agentId),
      passedOwn: (agencyId, clientId) => repo.passedOwn(tx, agencyId, clientId),
      markPassed: (agencyId, clientId, candidateId, reason, accountId, byClient) =>
        repo.markPassed(tx, agencyId, clientId, candidateId, reason, accountId, byClient),
      markUnpassed: (agencyId, clientId, candidateId, accountId) =>
        repo.markUnpassed(tx, agencyId, clientId, candidateId, accountId),
      markSeen: (agencyId, clientId, candidateId) =>
        repo.markSeen(tx, agencyId, clientId, candidateId),
      readiness: (agencyId, clientId) => repo.readiness(tx, agencyId, clientId),
      setOverride: (agencyId, clientId, accountId, reason) =>
        repo.setOverride(tx, agencyId, clientId, accountId, reason),
      appendEvent: (event) => this.events.append(tx, event),
    };
  }
}
