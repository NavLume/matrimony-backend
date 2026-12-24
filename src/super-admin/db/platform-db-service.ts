import type {
  ActivityWho,
  LeadFilter,
  LeadSearch,
  PlatformAction,
  PlatformAgency,
  SettlementInput,
  LIST_VIEWS,
} from '../bo/platform.js';
import type { LeadSource } from '../../bo/consultation.js';
import type { Database } from '../../db/config/database.js';
import type { LeadReportRepository } from '../../db/raw/repository/lead-report-repository.js';
import type { PlatformRepository } from './repository/platform-repository.js';

const LATEST = 6;
const EVERY = 1_000_000;

/**
 * The only door between the platform owners' panel and the database. An agency is read in a read-only transaction inside
 * that agency's own isolation, one agency at a time; the panel's own tables and the platform's switches on an agency are
 * reached in a platform transaction, and every change writes its log line in the same one.
 */
export class PlatformDbService {
  constructor(
    private readonly db: Pick<Database, 'readOnly' | 'platform'>,
    private readonly repository: PlatformRepository,
    private readonly reports: Pick<LeadReportRepository, 'visits' | 'bySource'>,
  ) {}

  operatorByEmail(email: string) {
    return this.db.platform((tx) => this.repository.operatorByEmail(tx, email));
  }
  operatorById(id: string) {
    return this.db.platform((tx) => this.repository.operatorById(tx, id));
  }
  signedIn(id: string, requestId: string) {
    return this.db.platform(async (tx) => {
      await this.repository.signedIn(tx, id);
      await this.repository.audit(tx, { operatorId: id, action: 'auth.signed_in', requestId });
    });
  }
  setPassword(id: string, hash: string, requestId: string) {
    return this.db.platform(async (tx) => {
      await this.repository.setPassword(tx, id, hash);
      await this.repository.audit(tx, {
        operatorId: id,
        action: 'auth.password_changed',
        requestId,
      });
    });
  }
  auditLog(filter: Parameters<PlatformRepository['auditLog']>[1], limit: number, offset: number) {
    return this.db.platform(async (tx) => ({
      rows: await this.repository.auditLog(tx, filter, limit, offset),
      operators: await this.repository.operators(tx),
    }));
  }
  /** Writes down that someone opened a list that names people; once for looks close together. */
  listViewed(
    agencyId: string,
    operatorId: string,
    action: (typeof LIST_VIEWS)[number],
    searched: boolean,
    requestId: string,
  ) {
    return this.db.platform((tx) =>
      this.repository.listViewed(tx, { agencyId, operatorId, action, searched, requestId }),
    );
  }

  agency(agencyId: string) {
    return this.db.readOnly(agencyId, (tx) => this.repository.agency(tx, agencyId));
  }
  summary(agencyId: string, month: string, count: number) {
    return this.db.readOnly(agencyId, async (tx) => {
      const agency = await this.repository.agency(tx, agencyId);
      if (!agency) return null;
      return {
        agency,
        months: await this.repository.months(tx, agencyId, month, count),
        standing: await this.repository.standing(tx, agencyId),
        latest: await this.repository.payments(tx, agencyId, 'all', LATEST),
      };
    });
  }
  leads(
    agencyId: string,
    query: {
      month: string;
      from: string;
      to: string;
      filter: LeadFilter;
      source: LeadSource | null;
      search: LeadSearch;
      limit: number;
      offset: number;
    },
  ) {
    return this.db.readOnly(agencyId, async (tx) => ({
      visits: await this.reports.visits(tx, agencyId, query.from, query.to),
      sources: await this.reports.bySource(tx, agencyId, query.from, query.to),
      ...(await this.repository.leads(tx, agencyId, query)),
    }));
  }
  people(agencyId: string, codes: string[]) {
    return this.db.readOnly(agencyId, (tx) => this.repository.people(tx, agencyId, codes));
  }
  money(agencyId: string, month: string) {
    return this.db.readOnly(agencyId, async (tx) => {
      const payments = await this.repository.payments(tx, agencyId, month);
      const every =
        month === 'all' ? payments : await this.repository.payments(tx, agencyId, 'all');
      const fees = { ...(await this.repository.feeRows(tx, agencyId)), payments: every };
      const { claimsWaiting, oldestClaimAt } = await this.repository.standing(tx, agencyId);
      return { payments, fees, claimsWaiting, oldestClaimAt };
    });
  }
  checks(agencyId: string) {
    return this.db.readOnly(agencyId, (tx) => this.repository.checks(tx, agencyId));
  }
  /** Every payment, for an account that has to add up. */
  payments(agencyId: string) {
    return this.db.readOnly(agencyId, (tx) => this.repository.payments(tx, agencyId, 'all', EVERY));
  }
  clients(agencyId: string, query: Parameters<PlatformRepository['clients']>[2]) {
    return this.db.readOnly(agencyId, (tx) => this.repository.clients(tx, agencyId, query));
  }
  paymentFile(agencyId: string, paymentId: string) {
    return this.db.readOnly(agencyId, (tx) => this.repository.paymentFile(tx, agencyId, paymentId));
  }
  /** Writes down that someone of ours opened a payment's file. */
  fileOpened(agencyId: string, operatorId: string, label: string, requestId: string) {
    return this.db.platform(
      (tx) =>
        this.repository.audit(tx, {
          operatorId,
          action: 'payment.file_opened',
          agencyId,
          reason: label,
          requestId,
        }),
      agencyId,
    );
  }
  staff(agencyId: string) {
    return this.db.readOnly(agencyId, (tx) => this.repository.staff(tx, agencyId));
  }
  activity(
    agencyId: string,
    filter: {
      prefixes: readonly string[];
      who: ActivityWho;
      staffId: string | null;
      from: string | null;
      to: string | null;
    },
    limit: number,
    offset: number,
  ) {
    return this.db.readOnly(agencyId, (tx) =>
      this.repository.activity(tx, agencyId, filter, limit, offset),
    );
  }

  /** The panel's own table, so a transaction of its own; the agency's are never read in one. */
  settlements(agencyId: string) {
    return this.db.platform((tx) => this.repository.settlements(tx, agencyId));
  }
  addSettlement(agencyId: string, operatorId: string, input: SettlementInput, requestId: string) {
    return this.db.platform(async (tx) => {
      await this.repository.addSettlement(tx, agencyId, operatorId, input);
      await this.repository.audit(tx, {
        operatorId,
        action: 'settlement.recorded',
        agencyId,
        reason: [`${input.amount} BDT`, input.paidOn, input.reference].filter(Boolean).join(', '),
        requestId,
      });
    });
  }
  /** False when there is no such line or it was cancelled before. */
  cancelSettlement(
    agencyId: string,
    operatorId: string,
    id: string,
    reason: string,
    requestId: string,
  ) {
    return this.db.platform(async (tx) => {
      const amount = await this.repository.cancelSettlement(tx, agencyId, operatorId, id, reason);
      if (amount === null) return false;
      await this.repository.audit(tx, {
        operatorId,
        action: 'settlement.cancelled',
        agencyId,
        reason: `${amount} BDT, ${reason}`,
        requestId,
      });
      return true;
    });
  }

  /** Changes a switch of an agency and logs it, both or neither. False when it already was so (nothing is logged). */
  change(
    agencyId: string,
    change: { status: PlatformAgency['status'] } | { chat: boolean },
    entry: { operatorId: string; action: PlatformAction; reason: string; requestId: string },
  ) {
    return this.db.platform(async (tx) => {
      const changed =
        'status' in change
          ? await this.repository.setStatus(tx, agencyId, change.status)
          : await this.repository.setChat(tx, agencyId, change.chat);
      if (changed) await this.repository.audit(tx, { ...entry, agencyId });
      return changed;
    }, agencyId);
  }
}
