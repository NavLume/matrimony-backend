import { randomUUID } from 'node:crypto';
import { canManage, isStaff } from '../bo/access.js';
import { POOL_LIMIT } from '../bo/candidate.js';
import { countFits, fitCountOf } from '../bo/fit-count.js';
import { ageOn } from '../bo/profile.js';
import type { ProfileRecord } from '../bo/profile-state.js';
import {
  LOCKED_CARDS,
  TRIAL_SUGGESTIONS,
  fillSlots,
  mayAppearInTrial,
  rankForTrial,
  systemMayPick,
  trialDetails,
  trialPhoto,
  type MemberTrial,
  type TrialCard,
  type TrialPoolEntry,
  type StaffTrial,
  type TrialPerson,
  type TrialPickInput,
  type TrialSlot,
} from '../bo/trial.js';
import type { TrialDbService, TrialUnit } from '../db/service/trial-db-service.js';
import { AppError } from '../exception/app-error.js';
import { journeyState } from './journey-state.js';
import type { ProfileActor } from './profile-service.js';

const closed = (enabled: boolean): MemberTrial => ({
  enabled,
  open: false,
  cards: [],
  locked: [],
  more: null,
});
const view = (trial: MemberTrial): MemberTrialView => ({ trial, lockedPhotoKeys: [] });

/** The member's trial with the storage keys of the locked photos, for the process only. */
export interface MemberTrialView {
  trial: MemberTrial;
  lockedPhotoKeys: (string | null)[];
}

/**
 * The three matches of "My matches" (WP10, `bo/trial.ts`). A member reads their three cards, their photos and the
 * locked row; staff of the client read the picks with suggestions and swap a card. Whether the cards show comes from
 * the same journey state the dashboard uses (agency switch on, identity verified, preferences given), so the two never
 * disagree.
 *
 * Nothing here returns more of a person to the member than a public "Meet our members" card does. The photo is decided
 * by `trialPhoto` and served by the process (blurred, or clear with the viewer's member code).
 */
export class TrialService {
  constructor(
    private readonly db: Pick<TrialDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The member's three cards, the locked row after them, and where each locked photo is stored (the process turns
   * those into blurred pictures; the keys never leave the server).
   */
  async member(actor: ProfileActor): Promise<MemberTrialView> {
    if (actor.role !== 'member') throw new AppError(403, 'FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await unit.ownProfile(actor.agencyId, actor.accountId);
      if (!own) return view(closed(false));
      const facts = await unit.stateFacts(actor.agencyId, own.id);
      if (!facts?.trialEnabled) return view(closed(false));
      if (!journeyState(facts).trialOpen) return view(closed(true));
      const client = await unit.lockClient(actor.agencyId, own.id);
      const gender = client?.data.profile.gender;
      if (!client || !gender)
        return view({ enabled: true, open: true, cards: [], locked: [], more: null });
      const today = this.now();
      const pool = await unit.pool(actor.agencyId, own.id, gender, POOL_LIMIT);
      const picks = await this.ensurePicks(unit, actor.agencyId, client, gender, pool);
      const ids = [...picks.values()];
      const people = byId(await unit.people(actor.agencyId, ids));
      const details = await unit.details(actor.agencyId, ids);
      const cards: TrialCard[] = [...picks.entries()].flatMap(([slot, id]) => {
        const person = people.get(id);
        const data = details.get(id);
        if (!person || !data) return [];
        // Cards open before the identity check now; a photo stays blurred until the viewer is verified.
        return [
          {
            slot,
            ...trialDetails(data, today),
            photo: trialPhoto(person, facts.verified),
            verified: person.verified,
          },
        ];
      });
      await unit.logViews(
        actor.agencyId,
        own.id,
        cards.map((card) => ({ viewedId: picks.get(card.slot)!, photo: card.photo })),
      );
      const picked = new Set(ids);
      const rest = rankForTrial(client.data, pool, today).filter(
        (entry) => !picked.has(entry.id) && systemMayPick(entry),
      );
      const lockedEntries = rest.slice(0, LOCKED_CARDS);
      const lockedPhotoKeys = await Promise.all(
        lockedEntries.map((entry) => unit.photoKey(actor.agencyId, entry.id)),
      );
      const more = countFits(
        client.data,
        {},
        pool.filter((row) => !picked.has(row.id)).map((row) => row.data),
        today,
      );
      return {
        trial: {
          enabled: true,
          open: true,
          cards,
          locked: lockedEntries.map((entry) => ({
            ...trialDetails(entry.data, today),
            photo: null,
          })),
          more: fitCountOf(more),
        },
        lockedPhotoKeys,
      };
    });
  }

  /**
   * A paid member opens one of their three cards (owner, 7 December 2026: once the fee is paid, no call is needed to
   * ask). The person joins the member's window, and the answer is their id, so the full profile page and the usual
   * request work. Before the search is activated: 409 SEARCH_NOT_ACTIVE. Before the member's biodata is live: 409
   * BIODATA_NOT_LIVE. A person staff removed or the member said no to: 409 PROFILE_NOT_AVAILABLE. A full window: 409
   * CAP_REACHED.
   */
  async open(
    actor: ProfileActor,
    slot: TrialSlot,
    correlationId: string,
  ): Promise<{ candidateId: string }> {
    if (actor.role !== 'member') throw new AppError(403, 'FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await unit.ownProfile(actor.agencyId, actor.accountId);
      if (!own) throw new AppError(404, 'PROFILE_NOT_FOUND');
      const facts = await unit.stateFacts(actor.agencyId, own.id);
      if (!facts || !journeyState(facts).activated) throw new AppError(409, 'SEARCH_NOT_ACTIVE');
      // Profiles open and requests go out only once the member's own biodata is live (checked by the agency).
      if (own.status !== 'active') throw new AppError(409, 'BIODATA_NOT_LIVE');
      await unit.lockClient(actor.agencyId, own.id);
      const pick = (await unit.picks(actor.agencyId, own.id)).find(
        (row) => row.slot === slot && row.live,
      );
      if (!pick) throw new AppError(404, 'PROFILE_NOT_FOUND');
      const outcome = await unit.releaseToClient(
        actor.agencyId,
        own.id,
        pick.candidateId,
        // Who chose the person: the adviser who swapped the card in, else the member who opened it.
        pick.pickedBy?.id ?? actor.accountId,
      );
      if (outcome === 'refused') throw new AppError(409, 'PROFILE_NOT_AVAILABLE');
      if (outcome === 'full') throw new AppError(409, 'CAP_REACHED');
      await unit.appendEvent({
        id: randomUUID(),
        agencyId: actor.agencyId,
        actorId: actor.accountId,
        subjectId: own.id,
        type: 'candidates.released',
        version: 1,
        occurredAt: this.now().toISOString(),
        correlationId,
      });
      return { candidateId: pick.candidateId };
    });
  }

  /** The photo of one card, if the member may see it now: where it is, whether it must be blurred, and whose code. */
  async photoKey(
    actor: ProfileActor,
    slot: TrialSlot,
  ): Promise<{ storageKey: string; blurred: boolean; viewerCode: string }> {
    if (actor.role !== 'member') throw new AppError(403, 'FORBIDDEN');
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await unit.ownProfile(actor.agencyId, actor.accountId);
      if (!own) throw new AppError(404, 'PHOTO_NOT_FOUND');
      const facts = await unit.stateFacts(actor.agencyId, own.id);
      if (!facts || !journeyState(facts).trialOpen) throw new AppError(404, 'PHOTO_NOT_FOUND');
      const pick = (await unit.picks(actor.agencyId, own.id)).find(
        (row) => row.slot === slot && row.live,
      );
      const person = pick && (await unit.people(actor.agencyId, [pick.candidateId]))[0];
      const viewer = await unit.viewer(actor.agencyId, own.id);
      if (!person || !viewer) throw new AppError(404, 'PHOTO_NOT_FOUND');
      const photo = trialPhoto(person, viewer.verified);
      const storageKey = photo === 'none' ? null : await unit.photoKey(actor.agencyId, person.id);
      if (!storageKey) throw new AppError(404, 'PHOTO_NOT_FOUND');
      return { storageKey, blurred: photo !== 'clear', viewerCode: viewer.memberCode };
    });
  }

  /** The client's cards and suggestions for their adviser (admin, or the agent who looks after the client). */
  async staff(actor: ProfileActor, profileId: string): Promise<StaffTrial> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, (unit) => this.staffView(unit, actor, profileId));
  }

  /** The adviser puts someone on a card. Allowed at any time, even after the client has seen it (owner, 6 December 2026). */
  async setPick(
    actor: ProfileActor,
    profileId: string,
    slot: TrialSlot,
    input: TrialPickInput,
    correlationId: string,
  ): Promise<StaffTrial> {
    this.requireStaff(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const client = await unit.lockClient(actor.agencyId, profileId);
      if (!client || !canManage(actor, client)) throw new AppError(404, 'PROFILE_NOT_FOUND');
      const facts = await unit.stateFacts(actor.agencyId, client.id);
      if (!facts?.trialEnabled) throw new AppError(409, 'TRIAL_OFF');
      const gender = client.data.profile.gender;
      if (!gender) throw new AppError(422, 'CLIENT_GENDER_REQUIRED');
      const candidateId =
        input.candidateId ?? (await unit.byCode(actor.agencyId, input.memberCode!));
      const [person] = candidateId ? await unit.people(actor.agencyId, [candidateId]) : [];
      if (!person) throw new AppError(404, 'CANDIDATE_NOT_FOUND');
      if (
        person.id === client.id ||
        person.status !== 'active' ||
        !person.gender ||
        person.gender === gender ||
        !mayAppearInTrial(person.visibility)
      )
        throw new AppError(422, 'CANDIDATE_NOT_ELIGIBLE');
      const current = await unit.picks(actor.agencyId, client.id);
      const elsewhere = current.find((row) => row.candidateId === person.id && row.slot !== slot);
      if (elsewhere) throw new AppError(409, 'TRIAL_PICK_TAKEN', { slot: elsewhere.slot });
      const same = current.find((row) => row.slot === slot)?.candidateId === person.id;
      if (!same) {
        await unit.setPick(actor.agencyId, client.id, slot, person.id, actor.accountId);
        await unit.appendEvent({
          id: randomUUID(),
          agencyId: actor.agencyId,
          actorId: actor.accountId,
          subjectId: client.id,
          type: 'trial.pick_changed',
          version: 1,
          occurredAt: this.now().toISOString(),
          correlationId,
        });
      }
      return this.staffView(unit, actor, profileId);
    });
  }

  // ------------------------------------------------------------------------------------------

  private async staffView(
    unit: TrialUnit,
    actor: ProfileActor,
    profileId: string,
  ): Promise<StaffTrial> {
    const client = await unit.lockClient(actor.agencyId, profileId);
    if (!client || !canManage(actor, client)) throw new AppError(404, 'PROFILE_NOT_FOUND');
    const facts = await unit.stateFacts(actor.agencyId, client.id);
    const enabled = facts?.trialEnabled === true;
    const open = facts ? journeyState(facts).trialOpen : false;
    const gender = client.data.profile.gender;
    if (!enabled || !gender) return { enabled, open, picks: [], suggestions: [] };
    // The system fills the cards the moment anyone looks, so the adviser sees what the client will see.
    await this.ensurePicks(unit, actor.agencyId, client, gender);
    const rows = await unit.picks(actor.agencyId, client.id);
    const people = byId(
      await unit.people(
        actor.agencyId,
        rows.map((row) => row.candidateId),
      ),
    );
    const viewed = await unit.viewedDays(actor.agencyId, client.id);
    const today = this.now();
    const picks = rows.flatMap((row) => {
      const person = people.get(row.candidateId);
      if (!person) return [];
      return [
        {
          slot: row.slot,
          candidateId: person.id,
          memberCode: person.memberCode,
          fullName: person.fullName,
          age: person.dateOfBirth ? ageOn(person.dateOfBirth, today) : null,
          highestDegreeCode: person.highestDegreeCode,
          visibility: person.visibility,
          photo: trialPhoto(person, facts?.verified === true),
          pickedBy: row.pickedBy,
          pickedAt: row.pickedAt,
          viewedDays: viewed.get(person.id) ?? 0,
        },
      ];
    });
    const picked = new Set(rows.map((row) => row.candidateId));
    const ranked = rankForTrial(
      client.data,
      await unit.pool(actor.agencyId, client.id, gender, POOL_LIMIT),
      today,
    );
    const suggestions = ranked
      .filter((entry) => !picked.has(entry.id) && mayAppearInTrial(entry.visibility))
      .slice(0, TRIAL_SUGGESTIONS);
    const suggested = byId(
      await unit.people(
        actor.agencyId,
        suggestions.map((entry) => entry.id),
      ),
    );
    return {
      enabled,
      open,
      picks,
      suggestions: suggestions.flatMap((entry) => {
        const person = suggested.get(entry.id);
        if (!person) return [];
        return [
          {
            candidateId: person.id,
            memberCode: person.memberCode,
            fullName: person.fullName,
            age: person.dateOfBirth ? ageOn(person.dateOfBirth, today) : null,
            highestDegreeCode: person.highestDegreeCode,
            visibility: person.visibility,
            hasPhoto: person.hasPhoto,
          },
        ];
      }),
    };
  }

  /**
   * The client's three cards, the empty or stale ones filled by the system from the best fits. Runs with the client's
   * row locked (the caller locked it), so two first reads cannot pick twice. Returns slot to person id.
   */
  private async ensurePicks(
    unit: TrialUnit,
    agencyId: string,
    client: ProfileRecord,
    gender: string,
    pool?: readonly TrialPoolEntry[],
  ): Promise<Map<TrialSlot, string>> {
    const rows = await unit.picks(agencyId, client.id);
    const kept = new Map<TrialSlot, string>(
      rows.filter((row) => row.live).map((row) => [row.slot, row.candidateId]),
    );
    if (kept.size < 3) {
      const ranked = rankForTrial(
        client.data,
        pool ?? (await unit.pool(agencyId, client.id, gender, POOL_LIMIT)),
        this.now(),
      );
      // A stale person stays out of the new picks too (they are not in the published pool anyway).
      for (const pick of fillSlots(kept, ranked)) {
        await unit.setPick(agencyId, client.id, pick.slot, pick.candidateId, null);
        kept.set(pick.slot, pick.candidateId);
      }
    }
    return new Map([...kept.entries()].sort(([a], [b]) => a - b));
  }

  private requireStaff(actor: ProfileActor) {
    if (!isStaff(actor.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
  }
}

const byId = (people: readonly TrialPerson[]) =>
  new Map(people.map((person) => [person.id, person]));
