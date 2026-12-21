import type {
  ClientPackage,
  Localized,
  MembershipPackage,
  PackageInput,
  PackageLook,
  PackageSnapshot,
} from '../../../bo/membership-package.js';
import { packageState } from '../../../bo/membership-package.js';
import type { Transaction } from '../../config/database.js';
import { startWaitingPackageSql } from '../query/client-package.js';

type Row = Record<string, unknown>;

export interface PackageProfile {
  id: string;
  memberCode: string;
  assignedAgentId: string | null;
  ownerAccountId: string | null;
}

/** A current package whose end is near or past, for the reminder round. */
export interface DuePackage {
  id: string;
  profileId: string;
  memberCode: string;
  agentId: string | null;
  endsAt: Date;
  endingRemindedAt: Date | null;
  expiredRemindedAt: Date | null;
}

const text = (value: unknown): Localized => {
  const raw = (value ?? {}) as Partial<Localized>;
  return { bn: raw.bn ?? '', en: raw.en ?? '' };
};

const packageOf = (row: Row): MembershipPackage => ({
  id: row.id as string,
  position: Number(row.position),
  look: row.look as PackageLook,
  name: text(row.name),
  badge: text(row.badge),
  summary: text(row.summary),
  features: ((row.features as unknown[]) ?? []).map(text),
  includesPrevious: row.includes_previous as boolean,
  durationMonths: row.duration_months === null ? null : Number(row.duration_months),
  visible: row.visible as boolean,
});

const iso = (value: unknown) => (value ? (value as Date).toISOString() : null);

const clientPackageOf = (row: Row, now: Date): ClientPackage => {
  const snapshot = row.snapshot as PackageSnapshot;
  return {
    id: row.id as string,
    packageId: row.package_id as string,
    look: snapshot.look,
    name: text(snapshot.name),
    badge: text(snapshot.badge),
    summary: text(snapshot.summary),
    features: (snapshot.features ?? []).map(text),
    durationMonths: row.duration_months === null ? null : Number(row.duration_months),
    state: packageState(
      {
        startsAt: (row.starts_at as Date | null) ?? null,
        endsAt: (row.ends_at as Date | null) ?? null,
        endedAt: (row.ended_at as Date | null) ?? null,
      },
      now,
    ),
    assignedAt: (row.assigned_at as Date).toISOString(),
    assignedBy: row.assigned_by_name as string,
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    endedAt: iso(row.ended_at),
    endReason: (row.end_reason as 'changed' | 'removed' | null) ?? null,
  };
};

const PACKAGE_COLUMNS = `id, position, look, name, badge, summary, features, includes_previous, duration_months, visible`;

const json = (value: unknown) => JSON.stringify(value);

/** The agency's packages and the packages given to clients (migration 106). */
export class PackageRepository {
  /** Every package not removed, in order. */
  async packages(tx: Transaction, agencyId: string): Promise<MembershipPackage[]> {
    const result = await tx.query(
      `SELECT ${PACKAGE_COLUMNS} FROM matrimony.membership_packages
        WHERE agency_id = $1 AND removed_at IS NULL ORDER BY position, created_at, id`,
      [agencyId],
    );
    return (result.rows as Row[]).map(packageOf);
  }

  async insertPackage(
    tx: Transaction,
    agencyId: string,
    input: PackageInput,
    position: number,
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.membership_packages
         (agency_id, position, look, name, badge, summary, features, includes_previous, duration_months, visible)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10) RETURNING id`,
      [
        agencyId,
        position,
        input.look,
        json(input.name),
        json(input.badge),
        json(input.summary),
        json(input.features),
        input.includesPrevious,
        input.durationMonths,
        input.visible,
      ],
    );
    return (result.rows[0] as Row).id as string;
  }

  /** False when the package does not exist or was removed. */
  async updatePackage(
    tx: Transaction,
    agencyId: string,
    id: string,
    input: PackageInput,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.membership_packages
          SET look = $3, name = $4::jsonb, badge = $5::jsonb, summary = $6::jsonb, features = $7::jsonb,
              includes_previous = $8, duration_months = $9, visible = $10, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [
        agencyId,
        id,
        input.look,
        json(input.name),
        json(input.badge),
        json(input.summary),
        json(input.features),
        input.includesPrevious,
        input.durationMonths,
        input.visible,
      ],
    );
    return result.rowCount === 1;
  }

  async removePackage(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.membership_packages SET removed_at = now(), updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id],
    );
    return result.rowCount === 1;
  }

  async setPosition(tx: Transaction, agencyId: string, id: string, position: number) {
    await tx.query(
      `UPDATE matrimony.membership_packages SET position = $3, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id, position],
    );
  }

  /** `lock` takes the same profile lock as every fee change, so a package and the first fee cannot cross. */
  async profileById(tx: Transaction, agencyId: string, profileId: string, lock = false) {
    return this.profile(tx, `agency_id = $1 AND id = $2`, [agencyId, profileId], lock);
  }

  async ownProfile(tx: Transaction, agencyId: string, accountId: string) {
    return this.profile(tx, `agency_id = $1 AND owner_account_id = $2`, [agencyId, accountId]);
  }

  /** Every package given to the client, the current one first, then newest first. */
  async clientPackages(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    now: Date,
  ): Promise<ClientPackage[]> {
    const result = await tx.query(
      `SELECT c.id, c.package_id, c.snapshot, c.duration_months, c.assigned_at, c.starts_at, c.ends_at,
              c.ended_at, c.end_reason, a.display_name AS assigned_by_name
         FROM matrimony.client_packages c
         JOIN matrimony.accounts a ON a.agency_id = c.agency_id AND a.id = c.assigned_by
        WHERE c.agency_id = $1 AND c.profile_id = $2
        ORDER BY (c.ended_at IS NULL) DESC, c.assigned_at DESC, c.id DESC
        LIMIT 50`,
      [agencyId, profileId],
    );
    return (result.rows as Row[]).map((row) => clientPackageOf(row, now));
  }

  /** Whether the client's total fee is set (the package period starts from it). */
  async hasTotalFee(tx: Transaction, agencyId: string, profileId: string): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.client_agreements WHERE agency_id = $1 AND profile_id = $2 AND stage = 'total'`,
      [agencyId, profileId],
    );
    return result.rowCount === 1;
  }

  async insertClientPackage(
    tx: Transaction,
    agencyId: string,
    row: {
      profileId: string;
      packageId: string;
      snapshot: PackageSnapshot;
      durationMonths: number | null;
      by: string;
      at: Date;
    },
  ) {
    await tx.query(
      `INSERT INTO matrimony.client_packages
         (agency_id, profile_id, package_id, snapshot, duration_months, assigned_by, assigned_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
      [
        agencyId,
        row.profileId,
        row.packageId,
        json(row.snapshot),
        row.durationMonths,
        row.by,
        row.at,
      ],
    );
  }

  /** Starts the client's waiting package at `at` (see `startWaitingPackageSql`). */
  async startWaiting(tx: Transaction, agencyId: string, profileId: string, at: Date) {
    await tx.query(startWaitingPackageSql, [agencyId, profileId, at]);
  }

  /** Ends the current package. False when there is none. */
  async endCurrent(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    by: string,
    reason: 'changed' | 'removed',
    at: Date,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.client_packages SET ended_at = $5, ended_by = $3, end_reason = $4
        WHERE agency_id = $1 AND profile_id = $2 AND ended_at IS NULL`,
      [agencyId, profileId, by, reason, at],
    );
    return result.rowCount === 1;
  }

  /** Current packages that end within `days` days or have ended, with a reminder still to send. */
  async dueReminders(
    tx: Transaction,
    agencyId: string,
    now: Date,
    days: number,
    limit: number,
  ): Promise<DuePackage[]> {
    const result = await tx.query(
      `SELECT c.id, c.profile_id, c.ends_at, c.ending_reminded_at, c.expired_reminded_at,
              p.member_code, p.assigned_agent_id
         FROM matrimony.client_packages c
         JOIN matrimony.member_profiles p ON p.agency_id = c.agency_id AND p.id = c.profile_id
        WHERE c.agency_id = $1 AND c.ended_at IS NULL AND c.ends_at IS NOT NULL
          AND c.ends_at <= $2::timestamptz + make_interval(days => $3)
          AND c.expired_reminded_at IS NULL
          AND p.erased_at IS NULL
        ORDER BY c.ends_at LIMIT $4`,
      [agencyId, now, days, limit],
    );
    return (result.rows as Row[]).map((row) => ({
      id: row.id as string,
      profileId: row.profile_id as string,
      memberCode: row.member_code as string,
      agentId: (row.assigned_agent_id as string | null) ?? null,
      endsAt: row.ends_at as Date,
      endingRemindedAt: (row.ending_reminded_at as Date | null) ?? null,
      expiredRemindedAt: (row.expired_reminded_at as Date | null) ?? null,
    }));
  }

  async markReminded(
    tx: Transaction,
    agencyId: string,
    id: string,
    which: 'ending' | 'expired',
    at: Date,
  ) {
    // An expired reminder also counts as the ending one, so a late round never sends both.
    await tx.query(
      which === 'ending'
        ? `UPDATE matrimony.client_packages SET ending_reminded_at = $3 WHERE agency_id = $1 AND id = $2`
        : `UPDATE matrimony.client_packages
              SET expired_reminded_at = $3, ending_reminded_at = coalesce(ending_reminded_at, $3)
            WHERE agency_id = $1 AND id = $2`,
      [agencyId, id, at],
    );
  }

  async adminIds(tx: Transaction, agencyId: string): Promise<string[]> {
    const result = await tx.query(
      `SELECT id FROM matrimony.accounts WHERE agency_id = $1 AND role = 'admin' AND status = 'active'`,
      [agencyId],
    );
    return (result.rows as Row[]).map((row) => row.id as string);
  }

  /** An inbox line for a staff member about a client; `what` is the client's member code. */
  async notifyStaff(
    tx: Transaction,
    agencyId: string,
    recipientId: string,
    template: 'package.ending' | 'package.expired',
    memberCode: string,
    profileId: string,
  ) {
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       VALUES ($1, $2, $3 || ':' || gen_random_uuid()::text, $3,
               jsonb_build_object('what', $4::text, 'forProfileId', $5::uuid, 'aboutProfileId', $5::uuid))`,
      [agencyId, recipientId, template, memberCode, profileId],
    );
  }

  private async profile(
    tx: Transaction,
    where: string,
    params: unknown[],
    lock = false,
  ): Promise<PackageProfile | null> {
    const result = await tx.query(
      `SELECT id, member_code, assigned_agent_id, owner_account_id
         FROM matrimony.member_profiles WHERE ${where} AND erased_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      params,
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          memberCode: row.member_code as string,
          assignedAgentId: (row.assigned_agent_id as string | null) ?? null,
          ownerAccountId: (row.owner_account_id as string | null) ?? null,
        }
      : null;
  }
}
