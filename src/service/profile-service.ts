import { randomUUID } from 'node:crypto';
import { canManage, isStaff, STATUS_MOVES } from '../bo/access.js';
import type { WorkflowEvent } from '../bo/event.js';
import {
  applyChanges,
  birthPrecisionOf,
  diffProfileData,
  isEmptyChange,
  mayBeUnderAge,
  missingRequired,
  NEWER_FIELDS,
  newMemberCode,
  type ProfileData,
  type ProfileInput,
} from '../bo/profile.js';
import type { OwnProfileState, PhoneCheck, ProfileRecord } from '../bo/profile-state.js';
import type { ProfileDbService, ProfileUnit } from '../db/service/profile-db-service.js';
import { AppError } from '../exception/app-error.js';

/** The signed-in account asking. The agency and the account always come from the verified session. */
export interface ProfileActor {
  agencyId: string;
  accountId: string;
  role: 'admin' | 'agent' | 'member' | 'guardian';
}

type EventType = Extract<
  WorkflowEvent['type'],
  | 'profile.submitted'
  | 'profile.approved'
  | 'profile.edit_requested'
  | 'profile.review_cancelled'
  | 'profile.status_changed'
  | 'profile.filled_by_staff'
  | 'client.created'
>;

const MEMBER_CODE_ATTEMPTS = 5;

/** One part of the content, with every field of `newer` the request left out taken from what is saved. */
function keepLeftOut<T extends object>(given: T, saved: T | undefined, newer: object): T {
  const out = { ...given } as Record<string, unknown>;
  for (const [key, empty] of Object.entries(newer))
    if (out[key] === undefined)
      out[key] = (saved as Record<string, unknown> | undefined)?.[key] ?? empty;
  return out as T;
}

/**
 * How much of the date of birth is known. When an older app left it out, the age limit is checked here once more: only
 * now is it known that the date it sent back stands for a whole year or month.
 */
function knownBirthPrecision(given: ProfileInput['profile'], saved?: ProfileData['profile']) {
  const precision = birthPrecisionOf(given, saved);
  if (
    given.dateOfBirth !== null &&
    !given.dateOfBirthPrecision &&
    precision !== 'day' &&
    mayBeUnderAge(given.dateOfBirth, precision, given.gender, new Date())
  )
    throw new AppError(400, 'INVALID_REQUEST', {
      fields: [{ path: 'profile.dateOfBirth', code: 'underAge' }],
    });
  return precision;
}

/** The content a request asks for. What an older app does not know, and so leaves out, is kept as saved. */
const dataOf = (input: ProfileInput, current?: ProfileData): ProfileData => ({
  profile: {
    ...keepLeftOut(input.profile, current?.profile, NEWER_FIELDS.profile),
    dateOfBirthPrecision: knownBirthPrecision(input.profile, current?.profile),
  },
  contact: keepLeftOut(input.contact, current?.contact, NEWER_FIELDS.contact),
  preferences: keepLeftOut(input.preferences, current?.preferences, NEWER_FIELDS.preferences),
});

/**
 * A profile and its review workflow, for a member's own profile and for an assisted client's.
 *
 * - A draft (or a rejected profile) is edited in place and saved as often as needed.
 * - Submitting locks it as "pending review". It can be withdrawn to edit again.
 * - Once published, a change is never applied directly: it becomes a review request carrying only
 *   the fields that differ, and the published version stays visible until it is approved.
 *
 * The rules are the same for both. What differs is who may act: a member on their own profile, or
 * staff on a client's (an admin on any, an agent on those assigned to them). Staff may change the
 * content only of an assisted client, never of a member who runs their own profile.
 *
 * Every rule that looks at the current state runs inside the transaction that holds the profile's
 * row lock, so two requests at once cannot both pass the same check.
 */
export class ProfileService {
  constructor(
    private readonly db: Pick<ProfileDbService, 'inTransaction' | 'read'>,
    private readonly now: () => Date = () => new Date(),
    private readonly memberCode: () => string = newMemberCode,
  ) {}

  // ------------------------------------------------------------------------------------------
  // A member's own profile
  // ------------------------------------------------------------------------------------------

  async get(actor: ProfileActor): Promise<OwnProfileState> {
    this.requireMember(actor);
    return this.db.read(actor.agencyId, actor.accountId);
  }

  /** Saves the draft, creating the profile on the first save. */
  async save(actor: ProfileActor, input: ProfileInput): Promise<OwnProfileState> {
    this.requireMember(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await unit.findByOwner(actor.agencyId, actor.accountId, true);
      if (!current) {
        // A first save has no version. One that claims a version refers to a profile that is gone.
        if (input.version != null) throw new AppError(409, 'PROFILE_VERSION_CONFLICT');
        await this.createDraft(unit, actor, dataOf(input));
        return this.stateOwnedBy(unit, actor);
      }
      await this.applySave(unit, actor, current, input);
      return this.stateOf(unit, actor.agencyId, current.id);
    });
  }

  /** Sends the saved draft for review. */
  async submit(
    actor: ProfileActor,
    version: number,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireMember(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindOwned(unit, actor);
      await this.applySubmit(unit, actor, current, version, correlationId);
      return this.stateOf(unit, actor.agencyId, current.id);
    });
  }

  /** Asks for changes to a published profile to be approved. */
  async requestEdit(
    actor: ProfileActor,
    input: ProfileInput,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireMember(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindOwned(unit, actor);
      await this.applyRequestEdit(unit, actor, current, input, correlationId);
      return this.stateOf(unit, actor.agencyId, current.id);
    });
  }

  /** Withdraws the waiting review. A first submission goes back to being an editable draft. */
  async cancelPending(actor: ProfileActor, correlationId: string): Promise<OwnProfileState> {
    this.requireMember(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindOwned(unit, actor);
      await this.applyCancel(unit, actor, current, correlationId);
      return this.stateOf(unit, actor.agencyId, current.id);
    });
  }

  // ------------------------------------------------------------------------------------------
  // An assisted client's profile, worked on by staff
  // ------------------------------------------------------------------------------------------

  /** A profile as staff see it, for a profile they may manage. */
  async getClient(actor: ProfileActor, profileId: string): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await this.mustFindManaged(unit, actor, profileId, false);
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  /**
   * Any profile's biodata, read only, for staff weighing a candidate before putting them before a client (owner,
   * 13 December 2026). Contact details (phone, email, the permanent address) are left out: they belong to the
   * client's own agent. Members and guardians are refused.
   */
  async person(actor: ProfileActor, profileId: string) {
    this.requireStaff(actor);
    const found = await this.db.inTransaction(actor.agencyId, (unit) =>
      unit.findById(actor.agencyId, profileId, false),
    );
    if (!found) throw new AppError(404, 'PROFILE_NOT_FOUND');
    const { profile, preferences } = found.data;
    return { ...found, data: { profile, preferences } };
  }

  /** Whether the client's mobile number has been reached, for staff who look after the client. */
  async phoneCheck(actor: ProfileActor, profileId: string): Promise<PhoneCheck> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await this.mustFindManaged(unit, actor, profileId, false);
      return unit.phoneCheck(actor.agencyId, profileId);
    });
  }

  /** Staff who reached the number say so. The number is the one on the profile now. */
  async confirmPhone(actor: ProfileActor, profileId: string): Promise<PhoneCheck> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await this.mustFindManaged(unit, actor, profileId, false);
      if (!(await unit.confirmPhone(actor.agencyId, profileId, actor.accountId)))
        throw new AppError(409, 'PHONE_MISSING');
      return unit.phoneCheck(actor.agencyId, profileId);
    });
  }

  /**
   * Creates the draft of an assisted client. The client has no login: the profile belongs to the
   * agency, created by this staff member and assigned to an agent.
   */
  async createClient(
    actor: ProfileActor,
    input: ProfileInput,
    assignedAgentId: string | null,
    correlationId: string,
  ): Promise<{ id: string; state: OwnProfileState }> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const data = dataOf(input);
      for (let attempt = 0; attempt < MEMBER_CODE_ATTEMPTS; attempt += 1) {
        const id = await unit.createClient(
          actor.agencyId,
          actor.accountId,
          assignedAgentId,
          this.memberCode(),
          data,
        );
        if (!id) continue;
        await unit.appendEvent(this.event('client.created', actor, id, correlationId));
        return { id, state: await this.stateOf(unit, actor.agencyId, id) };
      }
      throw new AppError(503, 'MEMBER_CODE_UNAVAILABLE');
    });
  }

  /**
   * Staff save a client's profile. For an assisted client, any time it may be edited. For a member who runs their own
   * profile, only while it is a draft or was sent back (29 November 2026, member UX spec G4 version 1): the member
   * sent their biodata as a file and the adviser fills in the form from it. The member is told and sends it
   * themselves; staff never submit a member's own profile, and never change it once it was sent.
   */
  async saveClient(
    actor: ProfileActor,
    profileId: string,
    input: ProfileInput,
    correlationId = '',
  ): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindManaged(unit, actor, profileId, true);
      const memberOwn = current.serviceMode !== 'assisted';
      if (memberOwn && current.status !== 'draft' && current.status !== 'rejected') {
        throw new AppError(403, 'PROFILE_SELF_SERVICE');
      }
      await this.applySave(unit, actor, current, input);
      if (memberOwn) {
        await unit.appendEvent(
          this.event('profile.filled_by_staff', actor, profileId, correlationId),
        );
      }
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  async submitClient(
    actor: ProfileActor,
    profileId: string,
    version: number,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindAssisted(unit, actor, profileId);
      await this.publishAssisted(unit, actor, current, version, correlationId);
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  async requestClientEdit(
    actor: ProfileActor,
    profileId: string,
    input: ProfileInput,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindAssisted(unit, actor, profileId);
      await this.changeAssisted(unit, actor, current, input, correlationId);
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  async cancelClientPending(
    actor: ProfileActor,
    profileId: string,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindAssisted(unit, actor, profileId);
      await this.applyCancel(unit, actor, current, correlationId);
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  /**
   * Moves a profile between its live states (active, paused, matched, closed). A profile waiting
   * for review cannot be moved: withdraw or decide the review first. Closed is final. This works
   * for a self-service member's profile too, since it changes whether the profile is shown, not
   * what it says.
   */
  async changeStatus(
    actor: ProfileActor,
    profileId: string,
    status: ProfileRecord['status'],
    version: number,
    correlationId: string,
  ): Promise<OwnProfileState> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await this.mustFindManaged(unit, actor, profileId, true);
      this.requireVersion(current, version);
      const allowed = STATUS_MOVES[current.status] as readonly string[];
      if (!allowed.includes(status)) throw new AppError(409, 'STATUS_CHANGE_NOT_ALLOWED');
      await unit.setStatus(actor.agencyId, current.id, status);
      // A profile that stops being published takes its waiting requests with it, and the people who
      // asked it are told why. Matched says so; paused and closed say it is not available.
      if (current.status === 'active' && status !== 'active') {
        await unit.withdrawOpenRequests(
          actor.agencyId,
          current.id,
          status === 'matched' ? 'matched' : 'unavailable',
        );
      }
      await unit.appendEvent(
        this.event('profile.status_changed', actor, current.id, correlationId),
      );
      return this.stateOf(unit, actor.agencyId, profileId);
    });
  }

  // ------------------------------------------------------------------------------------------
  // The rules, shared by both
  // ------------------------------------------------------------------------------------------

  private async applySave(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    input: ProfileInput,
  ) {
    this.requireVersion(current, input.version);
    if (current.status === 'pending_review') throw new AppError(409, 'PROFILE_LOCKED');
    if (current.status !== 'draft' && current.status !== 'rejected') {
      throw new AppError(409, 'PROFILE_EDIT_REQUIRES_REVIEW');
    }
    // Saving a rejected profile makes it a draft again, ready to be resubmitted.
    await unit.saveContent(actor.agencyId, current.id, 'draft', dataOf(input, current.data));
  }

  private async applySubmit(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    version: number,
    correlationId: string,
  ) {
    this.requireVersion(current, version);
    if (current.status === 'pending_review') throw new AppError(409, 'PROFILE_LOCKED');
    if (current.status !== 'draft' && current.status !== 'rejected') {
      throw new AppError(409, 'PROFILE_STATE_INVALID');
    }
    this.requireComplete(current.data, current.serviceMode === 'assisted');

    await unit.setStatus(actor.agencyId, current.id, 'pending_review');
    // The status change raised the version; the review is based on the version it will be judged against.
    const locked = await this.mustFindById(unit, actor.agencyId, current.id);
    await unit.insertReview(
      actor.agencyId,
      current.id,
      actor.accountId,
      'initial_submission',
      locked.version,
      locked.data,
    );
    await unit.appendEvent(this.event('profile.submitted', actor, current.id, correlationId));
  }

  /**
   * Staff send the biodata of a client with no login: it goes live at once, with no second person checking it
   * (owner decision, 13 December 2026). The review is still written, already approved by the sender, so the
   * client's history reads "sent" and "approved" as before, and every admin is told a new client was added.
   */
  private async publishAssisted(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    version: number,
    correlationId: string,
  ) {
    this.requireVersion(current, version);
    if (current.status === 'pending_review') throw new AppError(409, 'PROFILE_LOCKED');
    if (current.status !== 'draft' && current.status !== 'rejected') {
      throw new AppError(409, 'PROFILE_STATE_INVALID');
    }
    this.requireComplete(current.data, current.serviceMode === 'assisted');

    await unit.insertApprovedReview(
      actor.agencyId,
      current.id,
      actor.accountId,
      'initial_submission',
      current.version,
      current.data,
    );
    await unit.setStatus(actor.agencyId, current.id, 'active');
    await unit.appendEvent(this.event('profile.submitted', actor, current.id, correlationId));
    await unit.appendEvent(this.event('profile.approved', actor, current.id, correlationId));
  }

  /**
   * Staff change the live biodata of a client with no login: the change applies at once, recorded as an approved
   * change so the history keeps who changed what.
   */
  private async changeAssisted(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    input: ProfileInput,
    correlationId: string,
  ) {
    const proposed = dataOf(input, current.data);
    this.requireVersion(current, input.version);
    if (current.status === 'pending_review') throw new AppError(409, 'PROFILE_LOCKED');
    if (current.status !== 'active') throw new AppError(409, 'PROFILE_STATE_INVALID');
    // A change sent before this rule still waits in the queue: it is decided there first.
    if (await unit.pendingReview(actor.agencyId, current.id)) {
      throw new AppError(409, 'PROFILE_LOCKED');
    }

    const changes = diffProfileData(current.data, proposed);
    if (isEmptyChange(changes)) throw new AppError(422, 'NO_CHANGES');
    const merged = applyChanges(current.data, changes);
    this.requireComplete(merged, current.serviceMode === 'assisted');

    await unit.insertApprovedReview(
      actor.agencyId,
      current.id,
      actor.accountId,
      'field_update',
      current.version,
      changes,
    );
    await unit.saveContent(actor.agencyId, current.id, current.status, merged);
    await unit.appendEvent(this.event('profile.edit_requested', actor, current.id, correlationId));
    await unit.appendEvent(this.event('profile.approved', actor, current.id, correlationId));
  }

  private async applyRequestEdit(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    input: ProfileInput,
    correlationId: string,
  ) {
    const proposed = dataOf(input, current.data);
    this.requireVersion(current, input.version);
    if (current.status === 'pending_review') throw new AppError(409, 'PROFILE_LOCKED');
    if (current.status !== 'active') throw new AppError(409, 'PROFILE_STATE_INVALID');
    if (await unit.pendingReview(actor.agencyId, current.id)) {
      throw new AppError(409, 'PROFILE_LOCKED');
    }

    const changes = diffProfileData(current.data, proposed);
    if (isEmptyChange(changes)) throw new AppError(422, 'NO_CHANGES');
    // A published profile must stay complete, so a change cannot empty a required field.
    this.requireComplete(proposed, current.serviceMode === 'assisted');

    await unit.insertReview(
      actor.agencyId,
      current.id,
      actor.accountId,
      'field_update',
      current.version,
      changes,
    );
    await unit.appendEvent(this.event('profile.edit_requested', actor, current.id, correlationId));
  }

  private async applyCancel(
    unit: ProfileUnit,
    actor: ProfileActor,
    current: ProfileRecord,
    correlationId: string,
  ) {
    const pending = await unit.pendingReview(actor.agencyId, current.id);
    if (!pending) throw new AppError(404, 'NO_PENDING_REVIEW');

    await unit.cancelReview(actor.agencyId, pending.id);
    if (pending.kind === 'initial_submission') {
      await unit.setStatus(actor.agencyId, current.id, 'draft');
    }
    await unit.appendEvent(
      this.event('profile.review_cancelled', actor, current.id, correlationId),
    );
  }

  // ------------------------------------------------------------------------------------------
  // Access
  // ------------------------------------------------------------------------------------------

  // Only members have a profile of their own. Staff work on clients' profiles by id.
  private requireMember(actor: ProfileActor) {
    if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private requireStaff(actor: ProfileActor) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  /**
   * A profile staff may manage. One they may not manage is reported as not found, so an agent
   * cannot tell which profiles exist beyond their own.
   */
  private async mustFindManaged(
    unit: ProfileUnit,
    actor: ProfileActor,
    profileId: string,
    lock: boolean,
  ) {
    const profile = await unit.findById(actor.agencyId, profileId, lock);
    if (!profile || !canManage(actor, profile)) throw new AppError(404, 'PROFILE_NOT_FOUND');
    return profile;
  }

  /** A client whose content staff may change: an assisted client, never a member's own profile. */
  private async mustFindAssisted(unit: ProfileUnit, actor: ProfileActor, profileId: string) {
    const profile = await this.mustFindManaged(unit, actor, profileId, true);
    if (profile.serviceMode !== 'assisted') throw new AppError(403, 'PROFILE_SELF_SERVICE');
    return profile;
  }

  private requireVersion(current: ProfileRecord, version: number | null | undefined) {
    if (version == null || version !== current.version) {
      throw new AppError(409, 'PROFILE_VERSION_CONFLICT');
    }
  }

  private requireComplete(data: ProfileData, assisted: boolean) {
    const missing = missingRequired(data, assisted);
    if (missing.length > 0) {
      throw new AppError(422, 'PROFILE_INCOMPLETE', {
        fields: missing.map((path) => ({ path, code: 'required' })),
      });
    }
  }

  private async mustFindOwned(unit: ProfileUnit, actor: ProfileActor) {
    const profile = await unit.findByOwner(actor.agencyId, actor.accountId, true);
    if (!profile) throw new AppError(404, 'PROFILE_NOT_FOUND');
    return profile;
  }

  private async mustFindById(unit: ProfileUnit, agencyId: string, profileId: string) {
    const profile = await unit.findById(agencyId, profileId, true);
    if (!profile) throw new AppError(404, 'PROFILE_NOT_FOUND');
    return profile;
  }

  private async createDraft(unit: ProfileUnit, actor: ProfileActor, data: ProfileData) {
    for (let attempt = 0; attempt < MEMBER_CODE_ATTEMPTS; attempt += 1) {
      const id = await unit.create(actor.agencyId, actor.accountId, this.memberCode(), data);
      if (id) return id;
      // No row was added: either another request just created this member's profile, or the
      // random member code was already taken. Tell the two apart, and only retry for the code.
      if (await unit.findByOwner(actor.agencyId, actor.accountId, true)) {
        throw new AppError(409, 'PROFILE_VERSION_CONFLICT');
      }
    }
    throw new AppError(503, 'MEMBER_CODE_UNAVAILABLE');
  }

  private async stateOwnedBy(unit: ProfileUnit, actor: ProfileActor): Promise<OwnProfileState> {
    const profile = await unit.findByOwner(actor.agencyId, actor.accountId, false);
    if (!profile) return { profile: null, pendingReview: null, lastDecision: null };
    return this.stateOf(unit, actor.agencyId, profile.id);
  }

  private async stateOf(
    unit: ProfileUnit,
    agencyId: string,
    profileId: string,
  ): Promise<OwnProfileState> {
    const profile = await unit.findById(agencyId, profileId, false);
    if (!profile) return { profile: null, pendingReview: null, lastDecision: null };
    const [pendingReview, lastDecision] = await Promise.all([
      unit.pendingReview(agencyId, profile.id),
      unit.lastDecision(agencyId, profile.id),
    ]);
    return { profile, pendingReview, lastDecision };
  }

  private event(
    type: EventType,
    actor: ProfileActor,
    profileId: string,
    correlationId: string,
  ): WorkflowEvent {
    return {
      id: randomUUID(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      type,
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
      subjectId: profileId,
    };
  }
}
