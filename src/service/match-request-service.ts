import { randomUUID } from 'node:crypto';
import { canManage } from '../bo/access.js';
import type { WorkflowEvent } from '../bo/event.js';
import {
  sideState,
  type LaterDecision,
  type LaterInput,
  type MatchRequestInput,
  type MatchRequestView,
  type MatchSide,
} from '../bo/match-request.js';
import type { MatchProfile } from '../db/raw/repository/couple-match-repository.js';
import type {
  CoupleMatchDbService,
  CoupleMatchUnit,
} from '../db/service/couple-match-db-service.js';
import { AppError } from '../exception/app-error.js';
import { recordMatch } from './couple-match-service.js';
import type { ProfileActor } from './profile-service.js';

type EventType = Extract<
  WorkflowEvent['type'],
  'match.requested' | 'match.request_cancelled' | 'match.later_asked' | 'match.later_decided'
>;
type Pair = { interestId: string; a: MatchProfile; b: MatchProfile };
type Staff = Pick<ProfileActor, 'agencyId' | 'accountId' | 'role'>;
/**
 * Whether a side that is ready while the other is not is announced to the other side's staff: `quiet` only notes it
 * (the start already told them), `except` skips the person who made it ready (null in the rounds).
 */
type Tell = { quiet: true } | { except: string | null };

/** How many open requests one round looks at (the round runs every five minutes). */
const ROUND_LIMIT = 200;

/**
 * The match request (bo/match-request.ts): Match opens a request with one side per client, each side is settled by
 * its own agent (or an admin), and the match is recorded once both sides are ready, by whatever made the second side
 * ready: a "take it later" approved, a payment confirmed (`settleProfile`), or the five-minute round (`settleAll`).
 *
 * Every write locks the proposal and both profiles in a fixed order, like the direct match route, so two people
 * acting at once cannot record the match twice: the second finds the request closed.
 */
export class MatchRequestService {
  constructor(
    private readonly db: Pick<CoupleMatchDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
  ) {}

  async view(actor: ProfileActor, connectionId: string, forProfileId?: string) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      this.mayView(actor, pair);
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /**
   * Opens the request. Admin, or the agent of either client (the old "both clients" limit is gone). When both sides
   * are already ready, the match is recorded in the same step.
   */
  async start(
    actor: ProfileActor,
    connectionId: string,
    input: MatchRequestInput,
    correlationId: string,
    forProfileId?: string,
  ) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      this.mayView(actor, pair);
      await this.checkMatchable(unit, actor.agencyId, pair);
      if (await unit.matchRequest(actor.agencyId, connectionId, true))
        throw new AppError(409, 'MATCH_REQUEST_OPEN');
      const id = await unit.insertMatchRequest(actor.agencyId, {
        interestId: connectionId,
        by: actor.accountId,
        note: input.note ?? null,
        story: input.story ?? null,
        sides: [pair.a.id, pair.b.id],
      });
      if (!id) throw new AppError(409, 'MATCH_REQUEST_OPEN');
      await unit.appendEvent(this.event('match.requested', actor, id, correlationId));
      // The agent of each other side (every admin when it has none) is told, never the person who started it.
      for (const [mine, other] of [
        [pair.a, pair.b],
        [pair.b, pair.a],
      ] as const)
        for (const recipient of await this.staffOf(unit, actor.agencyId, mine))
          if (recipient !== actor.accountId)
            await unit.notifyStaff(actor.agencyId, recipient, 'match.requested', {
              forProfileId: mine.id,
              aboutProfileId: other.id,
              interestId: pair.interestId,
            });
      await this.settleIn(unit, actor, pair, correlationId, { quiet: true });
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /** Changes the note or the story draft of an open request. */
  async update(
    actor: ProfileActor,
    connectionId: string,
    input: MatchRequestInput,
    forProfileId?: string,
  ) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      this.mayView(actor, pair);
      const request = await this.openRequest(unit, actor.agencyId, connectionId);
      await unit.updateMatchRequest(actor.agencyId, request.id, {
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.story !== undefined ? { story: input.story } : {}),
      });
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /** Closes an open request without a match (admin, or the agent of either client). */
  async cancel(
    actor: ProfileActor,
    connectionId: string,
    correlationId: string,
    forProfileId?: string,
  ) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      this.mayView(actor, pair);
      const request = await this.openRequest(unit, actor.agencyId, connectionId);
      await unit.closeMatchRequest(actor.agencyId, request.id, {
        status: 'cancelled',
        by: actor.accountId,
      });
      await unit.appendEvent(
        this.event('match.request_cancelled', actor, request.id, correlationId),
      );
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /**
   * "Take it later" for one side: a date and a note for the admin. Its agent asks and an admin decides; an admin
   * asking is approved at once (and the date becomes the due date of what is still owed before the match).
   */
  async askLater(
    actor: ProfileActor,
    connectionId: string,
    profileId: string,
    input: LaterInput,
    correlationId: string,
    forProfileId?: string,
  ) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      const side = this.side(actor, pair, profileId);
      const request = await this.openRequest(unit, actor.agencyId, connectionId);
      const instalments = await unit.sideInstalments(actor.agencyId, side.id);
      if (sideState(instalments, null).owedBefore === 0)
        throw new AppError(409, 'NOTHING_OWED_BEFORE_MATCH');
      const admin = actor.role === 'admin';
      await unit.setLater(actor.agencyId, request.id, side.id, {
        dueOn: input.dueOn,
        note: input.note,
        by: actor.accountId,
        approvedBy: admin ? actor.accountId : null,
      });
      await unit.appendEvent(this.event('match.later_asked', actor, request.id, correlationId));
      if (admin) {
        await unit.setDueOfOwedBefore(actor.agencyId, side.id, input.dueOn, actor.accountId);
        await this.settleIn(unit, actor, pair, correlationId, { except: actor.accountId });
      } else {
        const other = side.id === pair.a.id ? pair.b : pair.a;
        for (const recipient of await unit.adminIds(actor.agencyId))
          await unit.notifyStaff(actor.agencyId, recipient, 'match.later_requested', {
            forProfileId: side.id,
            aboutProfileId: other.id,
            interestId: pair.interestId,
          });
      }
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /** Takes a side's "take it later" back (waiting, declined or approved), so the side waits for payment again. */
  async withdrawLater(
    actor: ProfileActor,
    connectionId: string,
    profileId: string,
    forProfileId?: string,
  ) {
    this.staffOnly(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      const side = this.side(actor, pair, profileId);
      const request = await this.openRequest(unit, actor.agencyId, connectionId);
      await unit.clearLater(actor.agencyId, request.id, side.id);
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /**
   * An admin approves or declines a waiting "take it later". Approved: the date becomes the due date of what is
   * still owed before the match, and the match is recorded when the other side is ready too. Declined: the side
   * waits for payment again and its agent reads the reason.
   */
  async decideLater(
    actor: ProfileActor,
    connectionId: string,
    profileId: string,
    decision: LaterDecision,
    correlationId: string,
    forProfileId?: string,
  ) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const pair = await this.pair(unit, actor.agencyId, connectionId);
      const side = this.side(actor, pair, profileId);
      const request = await this.openRequest(unit, actor.agencyId, connectionId);
      const later = (await unit.laterOfSides(actor.agencyId, request.id)).get(side.id);
      const done = await unit.decideLater(actor.agencyId, request.id, side.id, {
        approve: decision.approve,
        by: actor.accountId,
        reason: decision.approve ? null : (decision.reason ?? null),
      });
      if (!done || !later) throw new AppError(409, 'NOTHING_TO_DECIDE');
      await unit.appendEvent(this.event('match.later_decided', actor, request.id, correlationId));
      const other = side.id === pair.a.id ? pair.b : pair.a;
      for (const recipient of await this.staffOf(unit, actor.agencyId, side))
        if (recipient !== actor.accountId)
          await unit.notifyStaff(actor.agencyId, recipient, 'match.later_decided', {
            forProfileId: side.id,
            aboutProfileId: other.id,
            interestId: pair.interestId,
            what: decision.approve ? 'approved' : 'declined',
          });
      if (decision.approve) {
        await unit.setDueOfOwedBefore(actor.agencyId, side.id, later.dueOn, actor.accountId);
        await this.settleIn(unit, actor, pair, correlationId, { except: actor.accountId });
      }
      return this.read(unit, actor, pair, forProfileId);
    });
  }

  /** After a client's payment was confirmed: records the match of any request that became ready. */
  async settleProfile(agencyId: string, profileId: string, correlationId: string): Promise<number> {
    const interests = await this.db.inTransaction(agencyId, (unit) =>
      unit.openRequestsOf(agencyId, profileId),
    );
    return this.settleMany(agencyId, interests, correlationId);
  }

  /** The five-minute round: records every open request whose two sides are ready. */
  async settleAll(agencyId: string, correlationId: string): Promise<number> {
    const interests = await this.db.inTransaction(agencyId, (unit) =>
      unit.openMatchRequests(agencyId, ROUND_LIMIT),
    );
    return this.settleMany(agencyId, interests, correlationId);
  }

  private async settleMany(agencyId: string, interests: string[], correlationId: string) {
    let matched = 0;
    for (const interestId of interests) {
      const done = await this.db.inTransaction(agencyId, async (unit) => {
        const request = await unit.matchRequest(agencyId, interestId, true);
        if (!request || request.status !== 'open') return false;
        const pair = await this.pair(unit, agencyId, interestId);
        // The match is recorded in the name of the person who started the request.
        return this.settleIn(
          unit,
          { agencyId, accountId: request.startedBy, role: 'agent' },
          pair,
          correlationId,
          { except: null },
        );
      });
      if (done) matched += 1;
    }
    return matched;
  }

  /**
   * Records the match when the request is open and both sides are ready. A request whose proposal or clients can no
   * longer be matched (a profile paused, the proposal withdrawn) stays open for staff to see and cancel. When only one
   * side is ready, the other side's staff are told once (`tell`).
   */
  private async settleIn(
    unit: CoupleMatchUnit,
    actor: Staff,
    pair: Pair,
    correlationId: string,
    tell: Tell,
  ): Promise<boolean> {
    const request = await unit.matchRequest(actor.agencyId, pair.interestId, true);
    if (!request || request.status !== 'open') return false;
    const later = await unit.laterOfSides(actor.agencyId, request.id);
    const ready = new Set<string>();
    for (const profile of [pair.a, pair.b]) {
      const instalments = await unit.sideInstalments(actor.agencyId, profile.id);
      if (sideState(instalments, later.get(profile.id) ?? null).state === 'ready')
        ready.add(profile.id);
    }
    if (ready.size < 2) {
      await this.tellReady(unit, actor.agencyId, request.id, pair, ready, tell);
      return false;
    }
    try {
      await this.checkMatchable(unit, actor.agencyId, pair);
    } catch {
      return false;
    }
    const matchId = await recordMatch(
      unit,
      { actor, correlationId, now: this.now, newId: this.newId },
      pair,
      { note: request.note, story: request.story, fees: [] },
    );
    await unit.closeMatchRequest(actor.agencyId, request.id, {
      status: 'matched',
      matchId,
      by: actor.accountId,
    });
    // Both agents (every admin for a client with no agent) are told; the clients are told by the match event.
    const told = new Set<string>();
    for (const [mine, other] of [
      [pair.a, pair.b],
      [pair.b, pair.a],
    ] as const)
      for (const recipient of await this.staffOf(unit, actor.agencyId, mine))
        if (!told.has(`${recipient}:${mine.id}`)) {
          told.add(`${recipient}:${mine.id}`);
          await unit.notifyStaff(actor.agencyId, recipient, 'match.recorded_staff', {
            forProfileId: mine.id,
            aboutProfileId: other.id,
            interestId: pair.interestId,
          });
        }
    return true;
  }

  /** One side ready, the other not: the other side's agent (or every admin) hears it once per side. */
  private async tellReady(
    unit: CoupleMatchUnit,
    agencyId: string,
    requestId: string,
    pair: Pair,
    ready: ReadonlySet<string>,
    tell: Tell,
  ) {
    for (const [mine, other] of [
      [pair.a, pair.b],
      [pair.b, pair.a],
    ] as const) {
      if (!ready.has(mine.id) || ready.has(other.id)) continue;
      if (!(await unit.markReadyNotified(agencyId, requestId, mine.id)) || 'quiet' in tell)
        continue;
      for (const recipient of await this.staffOf(unit, agencyId, other))
        if (recipient !== tell.except)
          await unit.notifyStaff(agencyId, recipient, 'match.side_ready', {
            forProfileId: other.id,
            aboutProfileId: mine.id,
            interestId: pair.interestId,
          });
    }
  }

  private async read(
    unit: CoupleMatchUnit,
    actor: Staff,
    pair: Pair,
    forProfileId?: string,
  ): Promise<MatchRequestView> {
    const request = await unit.matchRequest(actor.agencyId, pair.interestId);
    const later = request ? await unit.laterOfSides(actor.agencyId, request.id) : new Map();
    const sideOf = async (profile: MatchProfile): Promise<MatchSide> => {
      const instalments = await unit.sideInstalments(actor.agencyId, profile.id);
      const laterState = later.get(profile.id) ?? null;
      return {
        profileId: profile.id,
        memberCode: profile.memberCode,
        fullName: profile.fullName,
        agentName: profile.assignedAgentId
          ? await unit.agentName(actor.agencyId, profile.assignedAgentId)
          : null,
        canAct: this.mayAct(actor, profile),
        instalments,
        ...sideState(instalments, laterState),
        later: laterState,
      };
    };
    const first = forProfileId === pair.b.id ? pair.b : pair.a;
    const second = first === pair.a ? pair.b : pair.a;
    const matched = request?.status === 'matched';
    return {
      connectionId: pair.interestId,
      request: request
        ? {
            id: request.id,
            status: request.status,
            startedAt: request.startedAt,
            startedBy: request.startedByName,
            note: request.note,
            story: request.story,
          }
        : null,
      matchedAt: matched ? request.closedAt : null,
      canDecide: actor.role === 'admin',
      sides: [await sideOf(first), await sideOf(second)],
    };
  }

  private async pair(unit: CoupleMatchUnit, agencyId: string, interestId: string): Promise<Pair> {
    const interest = await unit.interest(agencyId, interestId);
    if (!interest) throw new AppError(404, 'CONNECTION_NOT_FOUND');
    // Locked in a fixed order, so two people acting on the same pair cannot deadlock.
    const [first, second] = [interest.aId, interest.bId].sort();
    const lockedFirst = await unit.profile(agencyId, first!);
    const lockedSecond = await unit.profile(agencyId, second!);
    const a = interest.aId === first ? lockedFirst : lockedSecond;
    const b = interest.aId === first ? lockedSecond : lockedFirst;
    if (!a || !b) throw new AppError(404, 'CONNECTION_NOT_FOUND');
    return { interestId, a, b };
  }

  private async checkMatchable(unit: CoupleMatchUnit, agencyId: string, pair: Pair) {
    const interest = await unit.interest(agencyId, pair.interestId);
    if (interest?.status !== 'accepted') throw new AppError(409, 'CONNECTION_NOT_ACCEPTED');
    if (await unit.existing(agencyId, pair.interestId)) throw new AppError(409, 'ALREADY_MATCHED');
    if (pair.a.status !== 'active' || pair.b.status !== 'active')
      throw new AppError(
        409,
        pair.a.status === 'matched' || pair.b.status === 'matched'
          ? 'ALREADY_MATCHED'
          : 'PROFILE_NOT_ACTIVE',
      );
  }

  private async openRequest(unit: CoupleMatchUnit, agencyId: string, interestId: string) {
    const request = await unit.matchRequest(agencyId, interestId, true);
    if (!request || request.status !== 'open') throw new AppError(409, 'NO_OPEN_MATCH_REQUEST');
    return request;
  }

  /** The staff who hear about a side: its agent, or every admin when it has none. */
  private async staffOf(unit: CoupleMatchUnit, agencyId: string, profile: MatchProfile) {
    return profile.assignedAgentId ? [profile.assignedAgentId] : unit.adminIds(agencyId);
  }

  private staffOnly(actor: ProfileActor) {
    if (actor.role !== 'admin' && actor.role !== 'agent') throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private mayAct(actor: Staff, profile: MatchProfile) {
    return actor.role === 'admin' || canManage(actor, profile);
  }

  /** An agent who looks after neither client is told the proposal is not theirs. */
  private mayView(actor: Staff, pair: Pair) {
    if (!this.mayAct(actor, pair.a) && !this.mayAct(actor, pair.b))
      throw new AppError(404, 'CONNECTION_NOT_FOUND');
  }

  /** The side a person acts on: only its own agent or an admin (403 MATCH_SIDE_NOT_YOURS). */
  private side(actor: Staff, pair: Pair, profileId: string) {
    this.mayView(actor, pair);
    const side = [pair.a, pair.b].find((profile) => profile.id === profileId);
    if (!side) throw new AppError(404, 'PROFILE_NOT_FOUND');
    if (!this.mayAct(actor, side)) throw new AppError(403, 'MATCH_SIDE_NOT_YOURS');
    return side;
  }

  private event(
    type: EventType,
    actor: Pick<ProfileActor, 'agencyId' | 'accountId'>,
    subjectId: string,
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
