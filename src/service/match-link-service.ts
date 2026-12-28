import { randomBytes, randomUUID } from 'node:crypto';
import type { WorkflowEvent } from '../bo/event.js';
import { fitCountOf } from '../bo/fit-count.js';
import {
  KEEP_ENDED_DAYS,
  MATCH_CARDS,
  MATCH_LINK_DAYS,
  MAX_ANSWERS,
  SHARED_LINK_DAYS,
  matchLinkState,
  type FitReason,
  type MatchAnswers,
  type MatchLink,
  type MatchLinkCard,
  type MatchLinkInput,
  type MatchLinkView,
} from '../bo/match-link.js';
import { trialDetails } from '../bo/trial.js';
import type { MatchLinkDbService, MatchLinkUnit } from '../db/service/match-link-db-service.js';
import type { MatchLinkRow } from '../db/raw/repository/match-link-repository.js';
import { AppError } from '../exception/app-error.js';
import type { ProfileActor } from './profile-service.js';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const DAY = 86_400_000;

/** The view before the pictures are made: the photo keys stand where the blurred pictures will be. */
export interface MatchLinkDraft extends Omit<MatchLinkView, 'cards' | 'others'> {
  cards: (Omit<MatchLinkCard, 'photo'> & { photoKey: string | null })[];
  otherKeys: string[];
}

/**
 * The rules of match links (see bo/match-link.ts). An agent works only their own links; an admin every link. A link
 * that is unknown, closed or out of date gives the visitor the same answer, 404, so a guess learns nothing.
 */
export class MatchLinkService {
  constructor(
    private readonly db: Pick<MatchLinkDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly random: (size: number) => Uint8Array = (size) => randomBytes(size),
  ) {}

  // ---- staff -------------------------------------------------------------------------------------

  async list(actor: ProfileActor): Promise<MatchLink[]> {
    const own = this.scope(actor);
    return this.db.inTransaction(actor.agencyId, (unit) =>
      unit.list(actor.agencyId, own, this.now()),
    );
  }

  async create(
    actor: ProfileActor,
    input: MatchLinkInput,
    correlationId: string,
  ): Promise<MatchLink> {
    this.scope(actor);
    const now = this.now();
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await unit.forgetOld(actor.agencyId, new Date(now.getTime() - KEEP_ENDED_DAYS * DAY));
      const days = input.shared ? SHARED_LINK_DAYS : MATCH_LINK_DAYS;
      const { id } = await this.insert(unit, actor.agencyId, {
        ...input,
        createdBy: actor.accountId,
        expiresAt: new Date(now.getTime() + days * DAY),
      });
      await unit.appendEvent(this.event(actor, id, 'match_link.created', correlationId));
      return (await unit.one(actor.agencyId, id, now))!;
    });
  }

  /** Stops a link at once; the page then says it no longer works. */
  async close(actor: ProfileActor, id: string, correlationId: string): Promise<MatchLink> {
    const own = this.scope(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const link = await unit.one(actor.agencyId, id, this.now());
      if (!link || (own && link.createdBy.id !== own)) throw new AppError(404, 'NOT_FOUND');
      if (link.state !== 'closed') {
        await unit.close(actor.agencyId, id);
        await unit.appendEvent(this.event(actor, id, 'match_link.closed', correlationId));
      }
      return (await unit.one(actor.agencyId, id, this.now()))!;
    });
  }

  // ---- the visitor -------------------------------------------------------------------------------

  /** The visitor's browser opened the page: noted once, with the people already picked when they come back. */
  async open(agencyId: string, token: string): Promise<MatchLinkDraft> {
    return this.db.inTransaction(agencyId, async (unit) => {
      const link = await this.working(unit, agencyId, token);
      if (link.shared) await unit.countOpening(agencyId, link.id);
      else if (!link.openedAt) await unit.markOpened(agencyId, link.id);
      return this.view(unit, agencyId, link);
    });
  }

  /**
   * The first answers of somebody on a link for many: a visit of their own under it, whose token the page keeps. It
   * ends with the link, and belongs to the same member of staff.
   */
  async visit(agencyId: string, token: string, answers: MatchAnswers): Promise<MatchLinkDraft> {
    return this.db.inTransaction(agencyId, async (unit) => {
      const link = await this.working(unit, agencyId, token);
      if (!link.shared) throw new AppError(404, 'NOT_FOUND');
      const visit = await this.insert(unit, agencyId, {
        label: link.label,
        locale: link.locale,
        createdBy: link.createdBy,
        expiresAt: new Date(link.expiresAt),
        shared: false,
        parentId: link.id,
      });
      const { ids: shown } = await unit.fits(agencyId, answers, MATCH_CARDS);
      await unit.markOpened(agencyId, visit.id);
      await unit.saveAnswers(agencyId, visit.id, answers, shown);
      const view = await this.view(unit, agencyId, {
        ...link,
        id: visit.id,
        shared: false,
        answers,
        shown,
        answerCount: 1,
      });
      return { ...view, visit: visit.token };
    });
  }

  /** The first answers pick the people; the same answers again show the same people without using up a try. */
  async answer(agencyId: string, token: string, answers: MatchAnswers): Promise<MatchLinkDraft> {
    return this.db.inTransaction(agencyId, async (unit) => {
      const link = await this.working(unit, agencyId, token);
      if (link.shared) throw new AppError(404, 'NOT_FOUND');
      const same =
        link.answers !== null &&
        (Object.keys(answers) as (keyof MatchAnswers)[]).every(
          (key) => link.answers![key] === answers[key],
        );
      if (same) return this.view(unit, agencyId, link);
      if (link.answerCount >= MAX_ANSWERS) throw new AppError(409, 'MATCH_LINK_USED_UP');
      const { ids: shown } = await unit.fits(agencyId, answers, MATCH_CARDS);
      await unit.saveAnswers(agencyId, link.id, answers, shown);
      return this.view(unit, agencyId, {
        ...link,
        answers,
        shown,
        answerCount: link.answerCount + 1,
      });
    });
  }

  private async view(
    unit: MatchLinkUnit,
    agencyId: string,
    link: MatchLinkRow,
  ): Promise<MatchLinkDraft> {
    const base = {
      adviser: link.adviser,
      shared: link.shared,
      visit: null,
      seeking: link.answers?.seeking ?? null,
      answersLeft: MAX_ANSWERS - link.answerCount,
    };
    if (!link.answers) return { ...base, cards: [], otherKeys: [], more: fitCountOf(0) };
    const { answers } = link;
    const shown = await unit.stillShown(agencyId, link.shown);
    const details = await unit.details(agencyId, shown);
    const today = this.now();
    const cards: MatchLinkDraft['cards'] = [];
    for (const id of shown) {
      const data = details.get(id);
      if (!data) continue;
      const facts = trialDetails(data, today);
      const fits: FitReason[] = ['age'];
      if (facts.districtCode === answers.districtCode) fits.push('district');
      fits.push('religion');
      cards.push({ ...facts, fits, photoKey: await unit.photoKey(agencyId, id) });
    }
    const all = await unit.fits(agencyId, answers, MATCH_CARDS * 2);
    const others = all.ids.filter((id) => !link.shown.includes(id)).slice(0, MATCH_CARDS);
    const otherKeys: string[] = [];
    for (const id of others) {
      const key = await unit.photoKey(agencyId, id);
      if (key) otherKeys.push(key);
    }
    return { ...base, cards, otherKeys, more: fitCountOf(Math.max(0, all.total - cards.length)) };
  }

  /** Stores a link or a visit under a token nobody has. */
  private async insert(
    unit: MatchLinkUnit,
    agencyId: string,
    link: Omit<Parameters<MatchLinkUnit['insert']>[1], 'token'>,
  ): Promise<{ id: string; token: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const token = this.token();
      const id = await unit.insert(agencyId, { ...link, token });
      if (id) return { id, token };
    }
    throw new AppError(503, 'TRY_AGAIN');
  }

  private async working(unit: MatchLinkUnit, agencyId: string, token: string) {
    const link = await unit.lockByToken(agencyId, token);
    if (!link || matchLinkState(link, this.now()) !== 'open') throw new AppError(404, 'NOT_FOUND');
    return link;
  }

  /** Null for an admin (every link), the agent's own id for an agent. */
  private scope(actor: ProfileActor): string | null {
    if (actor.role === 'admin') return null;
    if (actor.role === 'agent') return actor.accountId;
    throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  /** Twelve random characters with no look-alikes (about 59 bits). Bytes past the last whole round are drawn again. */
  private token(): string {
    const limit = 256 - (256 % ALPHABET.length);
    let out = '';
    while (out.length < 12)
      for (const byte of this.random(16))
        if (byte < limit && out.length < 12) out += ALPHABET[byte % ALPHABET.length];
    return out;
  }

  private event(
    actor: ProfileActor,
    subjectId: string,
    type: WorkflowEvent['type'],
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
