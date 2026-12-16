import { randomInt, randomUUID } from 'node:crypto';
import { canManage } from '../bo/access.js';
import type { MarkMatchedInput, UndoMatchInput } from '../bo/couple-match.js';
import type { WorkflowEvent } from '../bo/event.js';
import {
  MAX_ADMIN_STORIES,
  type AdminStory,
  type ManualStoryCreateInput,
  type ManualStoryUpdateInput,
} from '../bo/success-story.js';
import { isComplete, type StoryAnswerState } from '../bo/story-answer.js';
import type { MatchProfile } from '../db/raw/repository/couple-match-repository.js';
import type {
  CoupleMatchDbService,
  CoupleMatchUnit,
} from '../db/service/couple-match-db-service.js';
import type { MatchStory } from '../bo/match-request.js';
import { AppError } from '../exception/app-error.js';
import type { FileStorage } from '../storage/service/file-storage.js';
import type { ProfileActor } from './profile-service.js';

type EventType = Extract<
  WorkflowEvent['type'],
  | 'match.recorded'
  | 'match.undone'
  | 'payment.request_created'
  | 'story.created'
  | 'story.updated'
  | 'story.published'
  | 'story.hidden'
  | 'story.removed'
  | 'story.answered'
>;

/** What recording a match needs besides the transaction. */
export interface MatchContext {
  actor: Pick<ProfileActor, 'agencyId' | 'accountId'>;
  correlationId: string;
  now: () => Date;
  newId: () => string;
}

/**
 * Records a match inside the caller's transaction (both profiles already locked and checked): both clients leave the
 * search, an older plan's success fee is set and asked for, every instalment nobody has asked for yet is opened (the
 * after-match ones, and those taken later), the record is kept, a story draft may start, and the event is appended.
 * Used by the direct route and by a match request once both sides are ready. Returns the match id.
 */
export async function recordMatch(
  unit: CoupleMatchUnit,
  ctx: MatchContext,
  pair: { interestId: string; a: MatchProfile; b: MatchProfile },
  input: {
    note: string | null;
    story: MatchStory | null;
    fees: { profileId: string; amount: number }[];
  },
): Promise<string> {
  const { agencyId, accountId } = ctx.actor;
  const { a, b } = pair;
  const event = (type: EventType, subjectId: string): WorkflowEvent => ({
    id: ctx.newId(),
    agencyId,
    actorId: accountId,
    subjectId,
    type,
    version: 1,
    occurredAt: ctx.now().toISOString(),
    correlationId: ctx.correlationId,
  });
  for (const profile of [a, b]) await unit.matchProfile(agencyId, profile.id);
  for (const fee of input.fees) {
    if (!(await unit.setSuccessFee(agencyId, fee.profileId, fee.amount, accountId)))
      throw new AppError(422, 'FEE_PLAN_TOTAL_TOO_HIGH');
  }
  const letters = (await unit.agencyAppCode(agencyId))?.replace(/[^A-Z]/g, '').slice(0, 2);
  const prefix = letters?.length === 2 ? letters : 'PY';
  const reference = () => `${prefix}-${Array.from({ length: 5 }, () => randomInt(2, 10)).join('')}`;
  for (const profile of [a, b]) {
    // An older two-part plan: its after-match request, from the plan (or the amount typed above).
    for (
      let attempt = 0;
      attempt < 12 && (await unit.wantsSuccessRequest(agencyId, profile.id));
      attempt++
    ) {
      const id = await unit.openSuccessRequest(agencyId, profile.id, reference(), accountId);
      if (id) await unit.appendEvent(event('payment.request_created', id));
    }
    // Instalments: everything not asked for yet is asked for now. A taken reference is tried again.
    let left = (await unit.sideInstalments(agencyId, profile.id)).filter(
      (item) => item.status === 'not_open',
    ).length;
    for (let attempt = 0; left > 0 && attempt < left + 12; attempt++) {
      const id = await unit.openNextInstalment(agencyId, profile.id, reference(), accountId);
      if (!id) continue;
      left -= 1;
      await unit.appendEvent(event('payment.request_created', id));
    }
  }
  const matchId = await unit.insertMatch(agencyId, {
    interestId: pair.interestId,
    a: a.id,
    b: b.id,
    by: accountId,
    note: input.note,
  });
  const story = input.story;
  if (story && (story.names.bn || story.names.en)) {
    await unit.insertStory(agencyId, {
      matchId,
      names: story.names,
      text: story.text,
      year: story.year ?? ctx.now().getUTCFullYear(),
      consentA: story.consentFrom.includes(a.id),
      consentB: story.consentFrom.includes(b.id),
      by: accountId,
    });
  }
  await unit.appendEvent(event('match.recorded', matchId));
  return matchId;
}

/**
 * The matched step (see bo/couple-match.ts).
 *
 * - Only for an accepted connection whose two clients are both published.
 * - An admin may mark any connection; an agent only one whose two clients they both look after. With
 *   two different agents it is an admin's step.
 * - Everything happens in one transaction: both clients, their other waiting proposals, the success
 *   fees, the record and the first draft of a story.
 */
export class CoupleMatchService {
  constructor(
    private readonly db: Pick<CoupleMatchDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly files?: Pick<FileStorage, 'delete'>,
  ) {}

  async markMatched(
    actor: ProfileActor,
    connectionId: string,
    input: MarkMatchedInput,
    correlationId: string,
  ): Promise<{ matchedAt: string }> {
    if (actor.role !== 'admin' && actor.role !== 'agent') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const interest = await unit.interest(actor.agencyId, connectionId);
      if (!interest) throw new AppError(404, 'CONNECTION_NOT_FOUND');
      // Locked in a fixed order, so two people marking the same pair cannot deadlock.
      const [first, second] = [interest.aId, interest.bId].sort();
      const lockedFirst = await unit.profile(actor.agencyId, first!);
      const lockedSecond = await unit.profile(actor.agencyId, second!);
      const a = interest.aId === first ? lockedFirst : lockedSecond;
      const b = interest.aId === first ? lockedSecond : lockedFirst;
      if (!a || !b) throw new AppError(404, 'CONNECTION_NOT_FOUND');
      this.allowed(actor, a, b);
      if (interest.status !== 'accepted') throw new AppError(409, 'CONNECTION_NOT_ACCEPTED');
      if (await unit.existing(actor.agencyId, connectionId))
        throw new AppError(409, 'ALREADY_MATCHED');
      if (a.status !== 'active' || b.status !== 'active')
        throw new AppError(
          409,
          a.status === 'matched' || b.status === 'matched'
            ? 'ALREADY_MATCHED'
            : 'PROFILE_NOT_ACTIVE',
        );
      const ids = new Set([a.id, b.id]);
      for (const fee of input.fees)
        if (!ids.has(fee.profileId))
          throw new AppError(400, 'INVALID_REQUEST', {
            fields: [{ path: 'fees', code: 'invalid' }],
          });
      await recordMatch(
        unit,
        { actor, correlationId, now: this.now, newId: this.newId },
        { interestId: connectionId, a, b },
        { note: input.note ?? null, story: input.story ?? null, fees: input.fees },
      );
      return { matchedAt: this.now().toISOString() };
    });
  }

  /**
   * Undoes a match, by the same people who may mark one (decided on 20 October 2026: anything can happen after
   * a match). Both clients go back to active, a success story is hidden, and the record stays with the
   * reason. Waiting proposals that were withdrawn when the match was marked stay withdrawn, and the success
   * fees agreed then are left for the admin to adjust in the payments.
   */
  async undoMatch(
    actor: ProfileActor,
    connectionId: string,
    input: UndoMatchInput,
    correlationId: string,
  ): Promise<void> {
    if (actor.role !== 'admin' && actor.role !== 'agent') throw new AppError(403, 'ROLE_FORBIDDEN');
    await this.db.inTransaction(actor.agencyId, async (unit) => {
      const interest = await unit.interest(actor.agencyId, connectionId);
      if (!interest) throw new AppError(404, 'CONNECTION_NOT_FOUND');
      const [first, second] = [interest.aId, interest.bId].sort();
      const lockedFirst = await unit.profile(actor.agencyId, first!);
      const lockedSecond = await unit.profile(actor.agencyId, second!);
      const a = interest.aId === first ? lockedFirst : lockedSecond;
      const b = interest.aId === first ? lockedSecond : lockedFirst;
      if (!a || !b) throw new AppError(404, 'CONNECTION_NOT_FOUND');
      this.allowed(actor, a, b);
      const matchId = await unit.standingMatch(actor.agencyId, connectionId);
      if (!matchId) throw new AppError(409, 'NOT_MATCHED');
      await unit.undoMatch(actor.agencyId, matchId, actor.accountId, input.reason);
      for (const profile of [a, b]) await unit.reopenProfile(actor.agencyId, profile.id);
      for (const profile of [a, b])
        await unit.cancelOpenSuccessRequests(actor.agencyId, profile.id, actor.accountId);
      await unit.hideStoryOfMatch(actor.agencyId, matchId);
      await unit.appendEvent(this.event('match.undone', actor, matchId, correlationId));
    });
  }

  /**
   * Publishes a success story or hides it again. Admins only. A match story needs both clients' agreement; one added
   * by hand needs the couple's permission recorded by the admin (409 CONSENT_MISSING otherwise).
   */
  async setStoryStatus(
    actor: ProfileActor,
    storyId: string,
    status: 'published' | 'hidden',
    correlationId: string,
  ): Promise<void> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    await this.db.inTransaction(actor.agencyId, async (unit) => {
      const result = await unit.setStoryStatus(actor.agencyId, storyId, status);
      if (!result) throw new AppError(404, 'STORY_NOT_FOUND');
      if (!result.changed) throw new AppError(409, 'CONSENT_MISSING');
      await unit.appendEvent(
        this.event(
          status === 'published' ? 'story.published' : 'story.hidden',
          actor,
          storyId,
          correlationId,
        ),
      );
    });
  }

  /**
   * Removes a success story's names and words for good. Admins only, with a reason. A client cannot do this in the
   * app: they ask the agency. 404 STORY_NOT_FOUND, 409 STORY_ALREADY_REMOVED.
   */
  async removeStory(
    actor: ProfileActor,
    storyId: string,
    reason: string,
    correlationId: string,
  ): Promise<void> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    const photo = await this.db.inTransaction(actor.agencyId, async (unit) => {
      const file = await unit.storyPhotoFile(actor.agencyId, storyId);
      const result = await unit.removeStory(actor.agencyId, storyId, actor.accountId, reason);
      if (result === 'missing') throw new AppError(404, 'STORY_NOT_FOUND');
      if (result === 'already') throw new AppError(409, 'STORY_ALREADY_REMOVED');
      await unit.appendEvent(this.event('story.removed', actor, storyId, correlationId));
      return file;
    });
    // The couple's face goes with the story. A file that cannot be deleted now is no longer linked or served.
    if (photo)
      await this.files?.delete(`${actor.agencyId}/stories/${photo}`).catch(() => undefined);
  }

  /** Every success story, from a match or added by hand, newest first (at most MAX_ADMIN_STORIES). Admins only. */
  async listStories(actor: ProfileActor): Promise<{ stories: AdminStory[] }> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    const stories = await this.db.inTransaction(actor.agencyId, (unit) =>
      unit.listStories(actor.agencyId, MAX_ADMIN_STORIES),
    );
    return { stories };
  }

  /**
   * Adds a success story of a couple who did not meet on the platform (see bo/success-story.ts). Admins only. It may
   * be published at once only with the couple's permission recorded (400, field `consent`).
   */
  async createManualStory(
    actor: ProfileActor,
    input: ManualStoryCreateInput,
    correlationId: string,
  ): Promise<AdminStory> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    if (input.publish && !input.consent)
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'consent', code: 'required' }],
      });
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const id = await unit.insertManualStory(actor.agencyId, {
        ...this.write(actor, input),
        publish: input.publish,
      });
      await unit.appendEvent(this.event('story.created', actor, id, correlationId));
      if (input.publish)
        await unit.appendEvent(this.event('story.published', actor, id, correlationId));
      return (await unit.story(actor.agencyId, id))!;
    });
  }

  /**
   * Changes a story added by hand: its names, words, date, year and the couple's permission. A match story's words
   * come from the matched step and are not edited here (409 STORY_NOT_MANUAL). The permission of a published story
   * cannot be taken away while it shows: it is hidden first (409 STORY_PUBLISHED).
   */
  async updateManualStory(
    actor: ProfileActor,
    storyId: string,
    input: ManualStoryUpdateInput,
    correlationId: string,
  ): Promise<AdminStory> {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const current = await unit.lockStoryForEdit(actor.agencyId, storyId);
      if (!current) throw new AppError(404, 'STORY_NOT_FOUND');
      if (current.source !== 'manual') throw new AppError(409, 'STORY_NOT_MANUAL');
      if (current.removed) throw new AppError(409, 'STORY_ALREADY_REMOVED');
      if (current.status === 'published' && !input.consent)
        throw new AppError(409, 'STORY_PUBLISHED');
      await unit.updateManualStory(actor.agencyId, storyId, this.write(actor, input));
      await unit.appendEvent(this.event('story.updated', actor, storyId, correlationId));
      return (await unit.story(actor.agencyId, storyId))!;
    });
  }

  /** The stored form of a story added by hand. With only a wedding date, its year is the story's year. */
  private write(actor: ProfileActor, input: ManualStoryUpdateInput) {
    return {
      names: input.names,
      text: input.text,
      year: input.year ?? (input.weddingDate ? Number(input.weddingDate.slice(0, 4)) : null),
      weddingDate: input.weddingDate,
      consentNote: input.consent?.note ?? null,
      by: actor.accountId,
    };
  }

  private allowed(actor: ProfileActor, a: MatchProfile, b: MatchProfile) {
    if (actor.role === 'admin') return;
    const who = { accountId: actor.accountId, role: actor.role };
    const mineA = canManage(who, a);
    const mineB = canManage(who, b);
    // An agent who looks after neither is told the connection is not theirs; one who looks after only
    // one side must ask an admin, because the other client has a different agent.
    if (!mineA && !mineB) throw new AppError(404, 'CONNECTION_NOT_FOUND');
    if (!(mineA && mineB)) throw new AppError(403, 'MATCH_NEEDS_ADMIN');
  }

  /**
   * "May we share your story?" for the signed-in member (Phase 7 of the owner's guide). Asked only once the journey
   * is complete: an active match and the after-match fee paid in full.
   */
  async storyAnswer(actor: ProfileActor): Promise<StoryAnswerState> {
    if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const match = await unit.ownMatch(actor.agencyId, actor.accountId);
      if (!match || !isComplete(match)) return { asked: false, answer: null };
      return { asked: true, answer: match.answer };
    });
  }

  /**
   * The member answers, and may change the answer later. "Yes" records their side's consent on the match's success
   * story, starting a draft with the couple's names when there is none (an admin still decides what is published);
   * "No" takes it away, and a published story is hidden. 409 STORY_NOT_ASKED before the journey is complete.
   */
  async answerStory(
    actor: ProfileActor,
    answer: boolean,
    correlationId: string,
  ): Promise<StoryAnswerState> {
    if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const match = await unit.ownMatch(actor.agencyId, actor.accountId);
      if (!match || !isComplete(match)) throw new AppError(409, 'STORY_NOT_ASKED');
      await unit.saveStoryAnswer(actor.agencyId, {
        matchId: match.matchId,
        profileId: match.profileId,
        answer,
        by: actor.accountId,
      });
      const story = await unit.storyOfMatch(actor.agencyId, match.matchId);
      if (story && !story.removed) {
        await unit.setStoryConsent(actor.agencyId, story.id, match.side, answer, actor.accountId);
      } else if (!story && answer) {
        const names = [match.names.a, match.names.b].filter(Boolean).join(' & ');
        await unit.insertStory(actor.agencyId, {
          matchId: match.matchId,
          names: names ? { en: names } : { en: 'A matched couple' },
          text: {},
          year: this.now().getUTCFullYear(),
          consentA: match.side === 'a',
          consentB: match.side === 'b',
          by: actor.accountId,
        });
      }
      await unit.appendEvent(this.event('story.answered', actor, match.matchId, correlationId));
      return { asked: true, answer };
    });
  }

  private event(
    type: EventType,
    actor: ProfileActor,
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
