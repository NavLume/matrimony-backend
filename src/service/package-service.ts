import { randomUUID } from 'node:crypto';
import { canManage } from '../bo/access.js';
import type { WorkflowEvent } from '../bo/event.js';
import {
  allFeatures,
  MAX_PACKAGES,
  PACKAGE_REMIND_DAYS,
  reminderDue,
  type ClientPackageView,
  type MembershipPackage,
  type PackageInput,
  type PublicPackage,
} from '../bo/membership-package.js';
import type { PackageProfile } from '../db/raw/repository/package-repository.js';
import type { PackageDbService, PackageUnit } from '../db/service/package-db-service.js';
import { AppError } from '../exception/app-error.js';
import type { ProfileActor } from './profile-service.js';

type EventType = Extract<
  WorkflowEvent['type'],
  | 'package.created'
  | 'package.updated'
  | 'package.removed'
  | 'package.reordered'
  | 'client_package.assigned'
  | 'client_package.ended'
  | 'client_package.ending_soon'
  | 'client_package.expired'
>;

export type PackageTarget = { kind: 'own' } | { kind: 'client'; profileId: string };

/**
 * Membership packages (docs/features/membership-packages.md).
 *
 * - The admin keeps the list. Removing a package only hides it; clients keep the copy they were given.
 * - The client's agent, or an admin, gives a client a package, changes it or takes it away. Giving one stores a copy
 *   of every service it includes, so a later edit of the package never changes what the client was promised.
 * - The period starts when the total fee is set (here when a fee already exists; otherwise PaymentService starts it).
 * - Nothing else reads a package: fees, payments and matching go on whatever it says, also after it ends.
 */
export class PackageService {
  constructor(
    private readonly db: Pick<PackageDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
  ) {}

  /** The visible packages, in order, for the public site. */
  async publicList(agencyId: string): Promise<PublicPackage[]> {
    return this.db.inTransaction(agencyId, async (unit) =>
      (await unit.packages(agencyId))
        .filter((item) => item.visible)
        .map(({ id, look, name, badge, summary, features, includesPrevious, durationMonths }) => ({
          id,
          look,
          name,
          badge,
          summary,
          features,
          includesPrevious,
          durationMonths,
        })),
    );
  }

  async adminList(actor: ProfileActor): Promise<MembershipPackage[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, (unit) => unit.packages(actor.agencyId));
  }

  async create(
    actor: ProfileActor,
    input: PackageInput,
    correlationId: string,
  ): Promise<MembershipPackage[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const list = await unit.packages(actor.agencyId);
      if (list.length >= MAX_PACKAGES) throw new AppError(409, 'PACKAGE_LIMIT');
      const last = list.reduce((max, item) => Math.max(max, item.position), 0);
      const id = await unit.insertPackage(actor.agencyId, input, last + 1);
      await unit.appendEvent(this.event('package.created', actor, id, correlationId));
      return unit.packages(actor.agencyId);
    });
  }

  async update(
    actor: ProfileActor,
    id: string,
    input: PackageInput,
    correlationId: string,
  ): Promise<MembershipPackage[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      if (!(await unit.updatePackage(actor.agencyId, id, input)))
        throw new AppError(404, 'PACKAGE_NOT_FOUND');
      await unit.appendEvent(this.event('package.updated', actor, id, correlationId));
      return unit.packages(actor.agencyId);
    });
  }

  async remove(
    actor: ProfileActor,
    id: string,
    correlationId: string,
  ): Promise<MembershipPackage[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      if (!(await unit.removePackage(actor.agencyId, id)))
        throw new AppError(404, 'PACKAGE_NOT_FOUND');
      await unit.appendEvent(this.event('package.removed', actor, id, correlationId));
      return unit.packages(actor.agencyId);
    });
  }

  /** A new order: every package, each once (400 ORDER_MISMATCH otherwise). */
  async reorder(
    actor: ProfileActor,
    ids: string[],
    correlationId: string,
  ): Promise<MembershipPackage[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const list = await unit.packages(actor.agencyId);
      const known = new Set(list.map((item) => item.id));
      if (
        ids.length !== list.length ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !known.has(id))
      )
        throw new AppError(400, 'ORDER_MISMATCH');
      for (const [index, id] of ids.entries())
        await unit.setPosition(actor.agencyId, id, index + 1);
      await unit.appendEvent(this.event('package.reordered', actor, null, correlationId));
      return unit.packages(actor.agencyId);
    });
  }

  async clientView(actor: ProfileActor, target: PackageTarget): Promise<ClientPackageView> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, target, false);
      return this.read(unit, actor, profile, target.kind === 'client');
    });
  }

  /**
   * Gives the client a package, or changes the one they have (the old one ends as `changed`). It starts at once when
   * the total fee is set, otherwise with the first fee. 409 PACKAGE_ALREADY_GIVEN when it is the current one already.
   */
  async assign(
    actor: ProfileActor,
    profileId: string,
    packageId: string,
    correlationId: string,
  ): Promise<ClientPackageView> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      const list = await unit.packages(actor.agencyId);
      const chosen = list.find((item) => item.id === packageId);
      if (!chosen) throw new AppError(404, 'PACKAGE_NOT_FOUND');
      const now = this.now();
      const [current] = await unit.clientPackages(actor.agencyId, profile.id, now);
      if (current && current.state !== 'ended' && current.packageId === packageId)
        throw new AppError(409, 'PACKAGE_ALREADY_GIVEN');
      if (current && current.state !== 'ended')
        await unit.endCurrent(actor.agencyId, profile.id, actor.accountId, 'changed', now);
      await unit.insertClientPackage(actor.agencyId, {
        profileId: profile.id,
        packageId,
        snapshot: {
          look: chosen.look,
          name: chosen.name,
          badge: chosen.badge,
          summary: chosen.summary,
          features: allFeatures(chosen, list),
        },
        durationMonths: chosen.durationMonths,
        by: actor.accountId,
        at: now,
      });
      if (await unit.hasTotalFee(actor.agencyId, profile.id))
        await unit.startWaiting(actor.agencyId, profile.id, now);
      await unit.appendEvent(
        this.event('client_package.assigned', actor, profile.id, correlationId),
      );
      return this.read(unit, actor, profile, true);
    });
  }

  /** Takes the client's package away (a fee agreed their own way). 409 NO_PACKAGE when there is none. */
  async end(
    actor: ProfileActor,
    profileId: string,
    correlationId: string,
  ): Promise<ClientPackageView> {
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const profile = await this.profileOf(unit, actor, { kind: 'client', profileId }, true);
      if (
        !(await unit.endCurrent(actor.agencyId, profile.id, actor.accountId, 'removed', this.now()))
      )
        throw new AppError(409, 'NO_PACKAGE');
      await unit.appendEvent(this.event('client_package.ended', actor, profile.id, correlationId));
      return this.read(unit, actor, profile, true);
    });
  }

  /**
   * The reminder round: 14 days before a package ends, and on the end date, the client's agent (every admin when there
   * is none) gets an inbox line, and the client one through the event. Each reminder is sent once. Ending stops
   * nothing. Returns how many reminders went out.
   */
  async remindDue(agencyId: string, correlationId: string): Promise<number> {
    return this.db.inTransaction(agencyId, async (unit) => {
      const now = this.now();
      let told = 0;
      for (const row of await unit.dueReminders(agencyId, now, PACKAGE_REMIND_DAYS, 500)) {
        const which = reminderDue(row, now);
        if (!which) continue;
        const staff = row.agentId ? [row.agentId] : await unit.adminIds(agencyId);
        for (const id of staff)
          await unit.notifyStaff(
            agencyId,
            id,
            which === 'ending' ? 'package.ending' : 'package.expired',
            row.memberCode,
            row.profileId,
          );
        await unit.markReminded(agencyId, row.id, which, now);
        await unit.appendEvent({
          id: this.newId(),
          agencyId,
          actorId: null,
          subjectId: row.profileId,
          type: which === 'ending' ? 'client_package.ending_soon' : 'client_package.expired',
          version: 1,
          occurredAt: now.toISOString(),
          correlationId,
        });
        told++;
      }
      return told;
    });
  }

  private async read(
    unit: PackageUnit,
    actor: ProfileActor,
    profile: PackageProfile,
    forStaff: boolean,
  ): Promise<ClientPackageView> {
    const rows = await unit.clientPackages(actor.agencyId, profile.id, this.now());
    const current = rows[0] && rows[0].state !== 'ended' ? rows[0] : null;
    if (!forStaff) return { current, history: [], options: [] };
    const options = (await unit.packages(actor.agencyId))
      .filter((item) => item.visible)
      .map(({ id, look, name, durationMonths }) => ({ id, look, name, durationMonths }));
    return { current, history: rows.filter((row) => row !== current), options };
  }

  /** The profile the actor may read or change the package of, or "not found". */
  private async profileOf(
    unit: PackageUnit,
    actor: ProfileActor,
    target: PackageTarget,
    lock: boolean,
  ): Promise<PackageProfile> {
    if (target.kind === 'own') {
      if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
      const own = await unit.ownProfile(actor.agencyId, actor.accountId);
      if (!own) throw new AppError(404, 'PROFILE_NOT_FOUND');
      return own;
    }
    if (actor.role !== 'admin' && actor.role !== 'agent') throw new AppError(403, 'ROLE_FORBIDDEN');
    const profile = await unit.profileById(actor.agencyId, target.profileId, lock);
    if (!profile || !canManage({ accountId: actor.accountId, role: actor.role }, profile))
      throw new AppError(404, 'PROFILE_NOT_FOUND');
    return profile;
  }

  private admin(actor: ProfileActor) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private event(
    type: EventType,
    actor: ProfileActor,
    subjectId: string | null,
    correlationId: string,
  ): WorkflowEvent {
    return {
      id: this.newId(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      subjectId,
      type,
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
    };
  }
}
