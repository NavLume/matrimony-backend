import { randomUUID } from 'node:crypto';
import { isStaff } from '../bo/access.js';
import type {
  AssignmentRecord,
  ClientInput,
  ClientListQuery,
  ClientMeta,
  ClientPage,
  StaffMember,
} from '../bo/client.js';
import type { WorkflowEvent } from '../bo/event.js';
import type { OwnProfileState } from '../bo/profile-state.js';
import { decodeCursor, encodeCursor } from '../bo/review.js';
import { STEP_SCAN, summariseSteps, type ClientStepSummary } from '../bo/client-step.js';
import type { ClientDbService, ClientUnit } from '../db/service/client-db-service.js';
import { normalizePhone } from '../bo/phone-number.js';
import { AppError } from '../exception/app-error.js';
import type { ProfileActor, ProfileService } from './profile-service.js';

/** A client's profile together with who looks after it. */
export interface ClientDetail {
  state: OwnProfileState;
  meta: ClientMeta;
}

type ProfileWork = Pick<
  ProfileService,
  | 'getClient'
  | 'createClient'
  | 'saveClient'
  | 'submitClient'
  | 'requestClientEdit'
  | 'cancelClientPending'
  | 'changeStatus'
>;

/**
 * Staff managing their clients.
 *
 * - An admin sees and works on every profile; an agent only on the profiles assigned to them. A
 *   profile an agent may not manage is reported as not found.
 * - An assisted client (no login) is created and edited by staff, and goes through the same review
 *   as a member's profile. A member who runs their own profile is never edited by staff: staff can
 *   only see it, change its status and see who looks after it.
 * - An agent's new client is assigned to that agent. Only an admin assigns clients, to any active
 *   admin or agent.
 *
 * The content rules (drafts, submitting, change requests, versions) are `ProfileService`'s; this
 * adds the list, the assignment and what a client's page needs besides the profile.
 */
export class ClientService {
  constructor(
    private readonly db: Pick<ClientDbService, 'inTransaction'>,
    private readonly profiles: ProfileWork,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(actor: ProfileActor, query: ClientListQuery): Promise<ClientPage> {
    this.requireStaff(actor);
    const after = query.after ? decodeCursor(query.after) : null;
    if (query.after && !after) throw new AppError(400, 'INVALID_REQUEST');
    // An agent's list is their own clients, whatever they ask for. The agent filter is an admin's.
    const isAdmin = actor.role === 'admin';
    const filter = {
      status: query.status,
      serviceMode: query.serviceMode,
      agentId: isAdmin && query.assignedTo && query.assignedTo !== 'none' ? query.assignedTo : null,
      unassignedOnly: isAdmin && query.assignedTo === 'none',
      search: query.q || undefined,
    };
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      // A step is worked out per row, so a step, owner or action filter reads a bounded number of rows and keeps the
      // matching ones.
      const scan = Boolean(query.step || query.owner || query.action);
      const rows = (
        await unit.list(actor.agencyId, filter, isAdmin ? null : actor.accountId, {
          limit: scan ? STEP_SCAN : query.limit,
          after,
        })
      ).filter(
        (row) =>
          (!query.step || row.step.step === query.step) &&
          (!query.owner || row.step.owner === query.owner) &&
          (!query.action || row.step.action === query.action),
      );
      const items = rows.slice(0, query.limit);
      const last = items.at(-1);
      return {
        items,
        next:
          rows.length > query.limit && last
            ? encodeCursor({ createdAt: last.position, id: last.id })
            : null,
      };
    });
  }

  /**
   * How many clients stand at each step, and the ones waiting on the agent (an admin: everyone's),
   * for the staff dashboard. Reads at most STEP_SCAN clients, most recently changed first.
   */
  async steps(actor: ProfileActor): Promise<ClientStepSummary> {
    this.requireStaff(actor);
    const isAdmin = actor.role === 'admin';
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const rows = await unit.list(
        actor.agencyId,
        {
          status: undefined,
          serviceMode: undefined,
          agentId: null,
          unassignedOnly: false,
          search: undefined,
        },
        isAdmin ? null : actor.accountId,
        { limit: STEP_SCAN, after: null },
      );
      return summariseSteps(rows);
    });
  }

  async detail(actor: ProfileActor, profileId: string): Promise<ClientDetail> {
    const state = await this.profiles.getClient(actor, profileId);
    return { state, meta: await this.metaOf(actor, profileId) };
  }

  async create(
    actor: ProfileActor,
    input: ClientInput,
    correlationId: string,
  ): Promise<{ id: string; detail: ClientDetail }> {
    this.requireStaff(actor);
    // An agent's client is theirs. An admin may hand it to anyone, or leave it unassigned.
    const requested = actor.role === 'admin' ? (input.assignedAgentId ?? null) : actor.accountId;
    if (requested) await this.requireAssignable(actor, requested);
    const created = await this.profiles.createClient(actor, input, requested, correlationId);
    return {
      id: created.id,
      detail: { state: created.state, meta: await this.metaOf(actor, created.id) },
    };
  }

  async save(actor: ProfileActor, profileId: string, input: ClientInput, correlationId = '') {
    return this.after(
      actor,
      profileId,
      await this.profiles.saveClient(actor, profileId, input, correlationId),
    );
  }

  async submit(actor: ProfileActor, profileId: string, version: number, correlationId: string) {
    return this.after(
      actor,
      profileId,
      await this.profiles.submitClient(actor, profileId, version, correlationId),
    );
  }

  async requestEdit(
    actor: ProfileActor,
    profileId: string,
    input: ClientInput,
    correlationId: string,
  ) {
    return this.after(
      actor,
      profileId,
      await this.profiles.requestClientEdit(actor, profileId, input, correlationId),
    );
  }

  async cancelPending(actor: ProfileActor, profileId: string, correlationId: string) {
    return this.after(
      actor,
      profileId,
      await this.profiles.cancelClientPending(actor, profileId, correlationId),
    );
  }

  async changeStatus(
    actor: ProfileActor,
    profileId: string,
    status: 'active' | 'paused' | 'matched' | 'closed',
    version: number,
    correlationId: string,
  ) {
    return this.after(
      actor,
      profileId,
      await this.profiles.changeStatus(actor, profileId, status, version, correlationId),
    );
  }

  /** Hands a profile to an agent, or to nobody. Admins only. */
  async assign(
    actor: ProfileActor,
    profileId: string,
    agentId: string | null,
    correlationId: string,
  ): Promise<ClientDetail> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    await this.db.inTransaction(actor.agencyId, async (unit) => {
      if (agentId) await this.requireAssignableIn(unit, actor, agentId);
      const changed = await unit.assign(actor.agencyId, profileId, agentId);
      if (!changed) throw new AppError(404, 'PROFILE_NOT_FOUND');
      // Choosing the same person again is not a change, and is not recorded as one.
      if (changed.previous !== agentId) {
        await unit.recordAssignment(actor.agencyId, {
          profileId,
          from: changed.previous,
          to: agentId,
          by: actor.accountId,
        });
      }
      await unit.appendEvent(this.event(actor, profileId, correlationId));
    });
    return this.detail(actor, profileId);
  }

  /**
   * Turns a staff account off or on. A disabled person can no longer sign in, and a session they
   * had stops working on its next request, because the account is read as active on every request.
   * Not your own account, and never the last admin: the agency must always have someone who can
   * change it back.
   */
  async setStaffStatus(
    actor: ProfileActor,
    accountId: string,
    status: 'active' | 'disabled',
    correlationId: string,
  ): Promise<StaffMember> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const member = await unit.staffMember(actor.agencyId, accountId);
      if (!member) throw new AppError(404, 'STAFF_NOT_FOUND');
      // An invitation that was never accepted is not an account to turn on or off.
      if (member.status === 'invited') throw new AppError(409, 'STAFF_NOT_ACCEPTED');
      if (status === 'disabled') {
        if (member.id === actor.accountId) throw new AppError(409, 'CANNOT_DISABLE_SELF');
        if (member.role === 'admin' && member.status === 'active') {
          if ((await unit.activeAdmins(actor.agencyId)) <= 1) {
            throw new AppError(409, 'LAST_ADMIN');
          }
        }
      }
      if (member.status !== status) {
        if (!(await unit.setStatus(actor.agencyId, accountId, status))) {
          throw new AppError(409, 'STAFF_NOT_ACCEPTED');
        }
        await unit.appendEvent({
          id: randomUUID(),
          agencyId: actor.agencyId,
          actorId: actor.accountId,
          type: status === 'disabled' ? 'staff.disabled' : 'staff.enabled',
          version: 1,
          occurredAt: this.now().toISOString(),
          correlationId,
          subjectId: accountId,
        });
      }
      return (await unit.staffMember(actor.agencyId, accountId))!;
    });
  }

  /**
   * Sets the office (branch) a staff member works at, or none. A client's office is the office of the agent who looks
   * after them: the member's Call sheet names it and uses its number and hours. 400 BRANCH_NOT_FOUND when the slug is
   * not one of the agency's offices.
   */
  async setStaffBranch(
    actor: ProfileActor,
    accountId: string,
    branch: string | null,
    correlationId: string,
  ): Promise<StaffMember> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const member = await unit.staffMember(actor.agencyId, accountId);
      if (!member) throw new AppError(404, 'STAFF_NOT_FOUND');
      if (branch !== null && !(await unit.branchSlugs(actor.agencyId)).includes(branch)) {
        throw new AppError(400, 'BRANCH_NOT_FOUND');
      }
      if (member.branch !== branch) {
        await unit.setBranch(actor.agencyId, accountId, branch);
        await unit.appendEvent({
          id: randomUUID(),
          agencyId: actor.agencyId,
          actorId: actor.accountId,
          type: 'staff.branch_changed',
          version: 1,
          occurredAt: this.now().toISOString(),
          correlationId,
          subjectId: accountId,
        });
      }
      return (await unit.staffMember(actor.agencyId, accountId))!;
    });
  }

  /**
   * Sets a staff member's work number, or clears it. A member sees their own adviser's number in the Call sheet (spec
   * OD4, owner decision 30 November 2026); the public site never shows it. 400 PHONE_INVALID when it is not a number.
   */
  async setStaffPhone(
    actor: ProfileActor,
    accountId: string,
    phone: string | null,
    correlationId: string,
  ): Promise<StaffMember> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    const next = phone === null || phone === '' ? null : normalizePhone(phone);
    if (phone !== null && phone !== '' && next === null) throw new AppError(400, 'PHONE_INVALID');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const member = await unit.staffMember(actor.agencyId, accountId);
      if (!member) throw new AppError(404, 'STAFF_NOT_FOUND');
      if (member.phone !== next) {
        await unit.setWorkPhone(actor.agencyId, accountId, next);
        await unit.appendEvent({
          id: randomUUID(),
          agencyId: actor.agencyId,
          actorId: actor.accountId,
          type: 'staff.work_phone_changed',
          version: 1,
          occurredAt: this.now().toISOString(),
          correlationId,
          subjectId: accountId,
        });
      }
      return (await unit.staffMember(actor.agencyId, accountId))!;
    });
  }

  /**
   * Hands every client of one agent to another, or to nobody. For an agent who is leaving: their
   * clients, their waiting requests and their reminders all move with them, because all of those
   * follow who looks after the client. Each move is kept in the client's history.
   */
  async handOver(
    actor: ProfileActor,
    fromAgentId: string,
    toAgentId: string | null,
    correlationId: string,
  ): Promise<{ moved: number }> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    if (fromAgentId === toAgentId) throw new AppError(422, 'AGENT_NOT_AVAILABLE');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const from = await unit.staffMember(actor.agencyId, fromAgentId);
      if (!from) throw new AppError(404, 'STAFF_NOT_FOUND');
      if (toAgentId) await this.requireAssignableIn(unit, actor, toAgentId);
      const moved = await unit.handOver(actor.agencyId, fromAgentId, toAgentId, actor.accountId);
      await unit.appendEvent({
        id: randomUUID(),
        agencyId: actor.agencyId,
        actorId: actor.accountId,
        type: 'staff.handed_over',
        version: 1,
        occurredAt: this.now().toISOString(),
        correlationId,
        subjectId: fromAgentId,
      });
      return { moved: moved.length };
    });
  }

  /** Who has looked after a client, newest first. Admins, and the agent who looks after them now. */
  async assignments(actor: ProfileActor, profileId: string): Promise<AssignmentRecord[]> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const meta = await unit.meta(actor.agencyId, profileId);
      if (!meta) throw new AppError(404, 'PROFILE_NOT_FOUND');
      const mine = meta.assignedAgent?.id === actor.accountId;
      if (actor.role !== 'admin' && !mine) throw new AppError(404, 'PROFILE_NOT_FOUND');
      return unit.assignments(actor.agencyId, profileId);
    });
  }

  /** The staff an admin may hand clients to. */
  async listStaff(actor: ProfileActor): Promise<StaffMember[]> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, (unit) => unit.staff(actor.agencyId));
  }

  // ------------------------------------------------------------------------------------------

  private async after(actor: ProfileActor, profileId: string, state: OwnProfileState) {
    return { state, meta: await this.metaOf(actor, profileId) } satisfies ClientDetail;
  }

  private async metaOf(actor: ProfileActor, profileId: string): Promise<ClientMeta> {
    const meta = await this.db.inTransaction(actor.agencyId, (unit) =>
      unit.meta(actor.agencyId, profileId),
    );
    if (!meta) throw new AppError(404, 'PROFILE_NOT_FOUND');
    return meta;
  }

  private requireAssignable(actor: ProfileActor, agentId: string) {
    return this.db.inTransaction(actor.agencyId, (unit) =>
      this.requireAssignableIn(unit, actor, agentId),
    );
  }

  /** A client can only be handed to an active admin or agent of this agency. */
  private async requireAssignableIn(unit: ClientUnit, actor: ProfileActor, agentId: string) {
    const member = await unit.staffMember(actor.agencyId, agentId);
    if (!member || member.status !== 'active') throw new AppError(422, 'AGENT_NOT_AVAILABLE');
  }

  private requireStaff(actor: ProfileActor) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private event(actor: ProfileActor, profileId: string, correlationId: string): WorkflowEvent {
    return {
      id: randomUUID(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      type: 'profile.assigned',
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
      subjectId: profileId,
    };
  }
}
