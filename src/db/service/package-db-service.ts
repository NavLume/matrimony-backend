import type { WorkflowEvent } from '../../bo/event.js';
import type { Database, Transaction } from '../config/database.js';
import type { EventRepository } from '../raw/repository/event-repository.js';
import type { PackageRepository } from '../raw/repository/package-repository.js';

type Bound<F> = F extends (tx: Transaction, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;
type PackageRepositoryBound = { [K in keyof PackageRepository]: Bound<PackageRepository[K]> };

/** Everything packages may do, bound to one open transaction, so a change and its event are kept together. */
export type PackageUnit = PackageRepositoryBound & {
  appendEvent(event: WorkflowEvent): Promise<void>;
};

export class PackageDbService {
  constructor(
    private readonly db: Database,
    private readonly repository: PackageRepository,
    private readonly events: EventRepository,
  ) {}

  inTransaction<T>(agencyId: string, work: (unit: PackageUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(agencyId, (tx) => work(this.unit(tx)));
  }

  private unit(tx: Transaction): PackageUnit {
    const repo = this.repository;
    return {
      packages: (...a) => repo.packages(tx, ...a),
      insertPackage: (...a) => repo.insertPackage(tx, ...a),
      updatePackage: (...a) => repo.updatePackage(tx, ...a),
      removePackage: (...a) => repo.removePackage(tx, ...a),
      setPosition: (...a) => repo.setPosition(tx, ...a),
      profileById: (...a) => repo.profileById(tx, ...a),
      ownProfile: (...a) => repo.ownProfile(tx, ...a),
      clientPackages: (...a) => repo.clientPackages(tx, ...a),
      hasTotalFee: (...a) => repo.hasTotalFee(tx, ...a),
      insertClientPackage: (...a) => repo.insertClientPackage(tx, ...a),
      startWaiting: (...a) => repo.startWaiting(tx, ...a),
      endCurrent: (...a) => repo.endCurrent(tx, ...a),
      dueReminders: (...a) => repo.dueReminders(tx, ...a),
      markReminded: (...a) => repo.markReminded(tx, ...a),
      adminIds: (...a) => repo.adminIds(tx, ...a),
      notifyStaff: (...a) => repo.notifyStaff(tx, ...a),
      appendEvent: (event) => this.events.append(tx, event),
    };
  }
}
