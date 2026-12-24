import { DEFAULT_VISIBLE_FIELDS, VISIBLE_FIELDS, type VisibleField } from '../bo/release.js';
import {
  PREVIEW_FIELDS,
  cardFields,
  hiddenFilters,
  type MatchPage,
  type MatchQuery,
  type ProfileDetail,
} from '../bo/matches.js';
import { decodeCursor, encodeCursor } from '../bo/review.js';
import type { MatchDbService, MatchUnit } from '../db/service/match-db-service.js';
import { AppError } from '../exception/app-error.js';
import type { ProfileActor } from './profile-service.js';

/**
 * A client's own matches (slices 3.D and 3.E, docs/features/discovery-loop.md).
 *
 * - Only a member sees this, and only through their own profile. Staff and other members get 403.
 * - Only profiles staff released into this member's window, and still published, are listed. A
 *   profile can also be looked at by someone who asked to connect with this member and is waiting
 *   for an answer, and by someone this member is connected to. Nothing else is reachable.
 * - Each profile carries only the fields staff allowed for this member (or the defaults when staff
 *   set nothing). Those are the only columns read, and contact details are not among the choices.
 *   The list is a preview of a few headline fields; the full view shows every allowed field.
 * - A search filter on a field the member may not see is refused: otherwise a hidden value could be
 *   found out by filtering for it.
 * - Contact details are shown only when the other person chose to share them after the connection was
 *   accepted.
 * - A member whose own profile is not published yet gets an empty window and their status, so the
 *   page can say what to wait for.
 */
/** Before a proposal is accepted: every field except the name and photo, which keep the staff's choice. */
const biodataFields = (visible: readonly VisibleField[]): VisibleField[] =>
  VISIBLE_FIELDS.filter(
    (field) => (field !== 'fullName' && field !== 'photo') || visible.includes(field),
  );

export class MatchService {
  constructor(
    private readonly db: Pick<MatchDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async page(actor: ProfileActor, query: MatchQuery): Promise<MatchPage> {
    this.requireMember(actor);
    const after = query.after ? decodeCursor(query.after) : null;
    if (query.after && !after) throw new AppError(400, 'INVALID_REQUEST');
    const { limit, after: _cursor, ...filters } = query;
    void _cursor;

    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await unit.ownProfile(actor.agencyId, actor.accountId);
      if (!own) {
        return {
          items: [],
          next: null,
          profileStatus: null,
          releasedTotal: 0,
          visibleFields: [],
          canSearchByCode: false,
        };
      }
      if (own.status !== 'active') {
        return {
          items: [],
          next: null,
          profileStatus: own.status,
          releasedTotal: 0,
          visibleFields: [],
          canSearchByCode: false,
        };
      }
      const settings = await unit.settings(actor.agencyId, own.id);
      const visible = settings?.visibleFields ?? DEFAULT_VISIBLE_FIELDS;
      const canSearchByCode = settings?.allowCodeSearch ?? false;
      const hidden = hiddenFilters(filters, visible, canSearchByCode);
      if (hidden.length > 0) {
        throw new AppError(400, 'FILTER_NOT_AVAILABLE', {
          fields: hidden.map((path) => ({ path, code: 'notAvailable' })),
        });
      }
      const preview = cardFields(visible.filter((field) => PREVIEW_FIELDS.includes(field)));
      const rows = await unit.page(
        actor.agencyId,
        own.id,
        preview,
        filters,
        { limit, after },
        this.now(),
      );
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        next:
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.position, id: last.candidateId })
            : null,
        profileStatus: own.status,
        releasedTotal: await unit.releasedTotal(actor.agencyId, own.id),
        visibleFields: [...visible],
        canSearchByCode,
      };
    });
  }

  /** The full view of one profile, with where the connection with them stands. */
  async detail(actor: ProfileActor, candidateId: string): Promise<ProfileDetail> {
    this.requireMemberOrGuardian(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await this.viewedProfile(unit, actor);
      // A matched client still sees the person they are matched with (VIEWABLE leaves out everyone else).
      if (!own || (own.status !== 'active' && own.status !== 'matched'))
        throw new AppError(404, 'PROFILE_NOT_FOUND');
      const visible = await this.visibleFields(unit, actor.agencyId, own.id);
      let found = await unit.person(actor.agencyId, own.id, candidateId, visible, this.now());
      if (!found) throw new AppError(404, 'PROFILE_NOT_FOUND');
      // A released profile (or one asking this client, or connected) shows the full biodata: release already needs
      // the client's first payment, so a paying client never waits for it (owner, 15 December 2026). Until the
      // proposal is accepted the name and the photo stay as staff chose; contact stays separate (shown only once
      // shared, which an acceptance now does) and the address never.
      const connected = found.link?.status === 'accepted';
      const fields = connected ? [...VISIBLE_FIELDS] : biodataFields(visible);
      if (fields.length !== visible.length) {
        const all = await unit.person(actor.agencyId, own.id, candidateId, fields, this.now());
        if (all) found = all;
      }
      const contact = found.link?.theyShared
        ? await unit.sharedContact(actor.agencyId, own.id, candidateId)
        : null;
      const details = await unit.fullDetails(actor.agencyId, own.id, candidateId);
      return {
        profile: found.item,
        connection: found.link,
        contact,
        visibleFields: fields,
        details,
      };
    });
  }

  /**
   * A profile's photo, if staff allow the member to see photos and may look at it: where it is, whether it must be
   * sent blurred, and the viewer's member code for the watermark.
   */
  async photoKey(
    actor: ProfileActor,
    candidateId: string,
  ): Promise<{ storageKey: string; blurred: boolean; viewerCode: string }> {
    this.requireMemberOrGuardian(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      const own = await this.viewedProfile(unit, actor);
      if (!own || (own.status !== 'active' && own.status !== 'matched'))
        throw new AppError(404, 'PHOTO_NOT_FOUND');
      const visible = await this.visibleFields(unit, actor.agencyId, own.id);
      if (!visible.includes('photo')) throw new AppError(404, 'PHOTO_NOT_FOUND');
      const photo = await unit.viewablePhoto(actor.agencyId, own.id, candidateId);
      if (!photo) throw new AppError(404, 'PHOTO_NOT_FOUND');
      return photo;
    });
  }

  /** The profile whose matches are read: the member's own, or the one a guardian looks after. */
  private viewedProfile(unit: MatchUnit, actor: ProfileActor) {
    return actor.role === 'guardian'
      ? unit.guardedProfile(actor.agencyId, actor.accountId)
      : unit.ownProfile(actor.agencyId, actor.accountId);
  }

  private requireMemberOrGuardian(actor: ProfileActor) {
    if (actor.role !== 'member' && actor.role !== 'guardian')
      throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private async visibleFields(
    unit: MatchUnit,
    agencyId: string,
    clientId: string,
  ): Promise<readonly VisibleField[]> {
    const saved = await unit.settings(agencyId, clientId);
    return saved?.visibleFields ?? DEFAULT_VISIBLE_FIELDS;
  }

  private requireMember(actor: ProfileActor) {
    if (actor.role !== 'member') throw new AppError(403, 'ROLE_FORBIDDEN');
  }
}
