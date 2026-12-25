import type { ClientStepName } from '../../bo/client-step.js';
import type { LeadSource } from '../../bo/consultation.js';
import { ACTIVITY_GROUPS } from '../../bo/activity.js';
import { bySourceOf, PLATFORM_SHARE_PERCENT, splitShare } from '../../bo/lead-report.js';
import {
  addMonths,
  attentionOf,
  bdDay,
  bdMonth,
  clientFees,
  lastDay,
  monthBefore,
  PLATFORM_PAGE,
  type ActivityWho,
  type ClientCame,
  type ClientFilter,
  leadSearch,
  type LeadFilter,
  type PlatformActivity,
  type PlatformAgencyDetail,
  type PlatformAudit,
  type PlatformAuditItem,
  clientSearch,
  IDLE_DAYS,
  LIST_VIEWS,
  type AuditKind,
  type PlatformCheck,
  type PlatformChecks,
  type PlatformStatement,
  statementOf,
  type PlatformClients,
  type PlatformDues,
  type PlatformLeads,
  type PlatformMoney,
  type PlatformOperator,
  type PlatformOverview,
  type PlatformPerson,
  type PlatformTeam,
  type SettlementInput,
} from '../bo/platform.js';
import type { ActivityGroup } from '../../bo/activity.js';
import type { FileStorage } from '../../storage/service/file-storage.js';
import type { PlatformDbService } from '../db/platform-db-service.js';
import { AppError } from '../../exception/app-error.js';

const MONTHS = 12;
const sumOf = (rows: { amount: number }[]) => rows.reduce((total, row) => total + row.amount, 0);

/** What the platform owners see and change (see bo/platform.ts). `agencyIds` are the agencies this server hosts. */
export class PlatformService {
  constructor(
    private readonly db: Pick<
      PlatformDbService,
      | 'agency'
      | 'summary'
      | 'leads'
      | 'clients'
      | 'money'
      | 'paymentFile'
      | 'fileOpened'
      | 'staff'
      | 'activity'
      | 'change'
      | 'auditLog'
      | 'listViewed'
      | 'checks'
      | 'people'
      | 'payments'
      | 'settlements'
      | 'addSettlement'
      | 'cancelSettlement'
    >,
    private readonly agencyIds: readonly string[],
    private readonly files: Pick<FileStorage, 'get'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Every hosted agency for a month (default: this one), and what needs a look. */
  async overview(query: { month?: string }): Promise<PlatformOverview> {
    const month = query.month ?? bdMonth(this.now());
    const details: PlatformAgencyDetail[] = [];
    // One at a time: each is a transaction of its own, and the pool is shared with the agencies' own requests.
    for (const id of this.agencyIds) {
      const detail = await this.read(id, month);
      if (detail) details.push(detail);
    }
    return {
      month,
      percent: PLATFORM_SHARE_PERCENT,
      agencies: details.map(({ agency, month, before, standing }) => ({
        agency,
        month,
        before,
        standing,
      })),
      // Made-up money is never added to the real.
      months: addMonths(details.filter((d) => !d.agency.isTest).map((detail) => detail.months)),
      attention: details.flatMap((detail) => detail.attention),
    };
  }

  async agency(id: string, query: { month?: string }): Promise<PlatformAgencyDetail> {
    const detail = await this.read(this.known(id), query.month ?? bdMonth(this.now()));
    if (!detail) throw new AppError(404, 'AGENCY_NOT_FOUND');
    return detail;
  }

  async leads(
    id: string,
    query: { month?: string; filter: LeadFilter; source?: LeadSource; q?: string; page: number },
  ): Promise<PlatformLeads> {
    const month = query.month ?? bdMonth(this.now());
    const { visits, sources, items, total } = await this.db.leads(this.known(id), {
      month,
      from: month === 'all' ? '2020-01-01' : `${month}-01`,
      to: lastDay(month === 'all' ? bdMonth(this.now()) : month),
      filter: query.filter,
      source: query.source ?? null,
      search: leadSearch(query.q),
      limit: PLATFORM_PAGE,
      offset: (query.page - 1) * PLATFORM_PAGE,
    });
    return {
      month,
      funnel: bySourceOf([
        ...sources,
        ...visits.map((v) => ({ source: v.source, visits: v.visits })),
      ]),
      items,
      total,
      page: query.page,
      pageSize: PLATFORM_PAGE,
    };
  }

  async money(id: string, query: { month?: string }): Promise<PlatformMoney> {
    const month = query.month ?? bdMonth(this.now());
    const { payments, fees, ...claims } = await this.db.money(this.known(id), month);
    const collected = sumOf(payments.filter((p) => !p.cancelled));
    return {
      month,
      percent: PLATFORM_SHARE_PERCENT,
      collected,
      share: splitShare(collected).share,
      ...claims,
      payments,
      fees: clientFees(fees, month),
    };
  }

  /** The account between the agency and us: our share, what was paid of it and what is left. */
  async dues(id: string): Promise<PlatformDues> {
    // Any month: only the figures since the start are used.
    const detail = await this.agency(id, {});
    const { agreed, collected, officePaid, share, toCome, received, outstanding } = detail.standing;
    return {
      percent: detail.percent,
      agreed,
      collected,
      share,
      officeShare: splitShare(officePaid).share,
      toCome,
      received,
      outstanding,
      settlements: await this.db.settlements(id),
    };
  }
  async addSettlement(
    operator: PlatformOperator,
    id: string,
    input: SettlementInput,
    requestId: string,
  ) {
    if (!(await this.db.agency(this.known(id)))) throw new AppError(404, 'AGENCY_NOT_FOUND');
    if (input.paidOn > bdDay(this.now()))
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'paidOn', code: 'outOfRange' }],
      });
    await this.db.addSettlement(id, operator.id, input, requestId);
    return this.dues(id);
  }
  async cancelSettlement(
    operator: PlatformOperator,
    id: string,
    settlementId: string,
    reason: string,
    requestId: string,
  ) {
    const done = await this.db.cancelSettlement(
      this.known(id),
      operator.id,
      settlementId,
      reason,
      requestId,
    );
    if (!done) throw new AppError(404, 'SETTLEMENT_NOT_FOUND');
    return this.dues(id);
  }

  async clients(
    id: string,
    query: {
      month?: string;
      filter: ClientFilter;
      came?: ClientCame;
      agent?: string;
      step?: ClientStepName;
      q?: string;
      page: number;
    },
  ): Promise<PlatformClients> {
    const month = query.month ?? bdMonth(this.now());
    const found = await this.db.clients(this.known(id), {
      month,
      filter: query.filter,
      came: query.came ?? null,
      agent: query.agent ?? null,
      step: query.step ?? null,
      search: clientSearch(query.q),
      limit: PLATFORM_PAGE,
      offset: (query.page - 1) * PLATFORM_PAGE,
    });
    return {
      month,
      percent: PLATFORM_SHARE_PERCENT,
      ...found,
      page: query.page,
      pageSize: PLATFORM_PAGE,
    };
  }

  /** The receipt kept with a payment. It names a client, so who opened which one is logged before it is shown. */
  async paymentFile(
    operator: PlatformOperator,
    id: string,
    paymentId: string,
    requestId: string,
  ): Promise<{ bytes: Buffer; mime: string }> {
    const found = await this.db.paymentFile(this.known(id), paymentId);
    const bytes = found && (await this.files.get(found.key));
    if (!found || !bytes) throw new AppError(404, 'PAYMENT_FILE_NOT_FOUND');
    await this.db.fileOpened(id, operator.id, found.label, requestId);
    return { bytes, mime: found.mime };
  }

  staff(id: string): Promise<PlatformTeam> {
    return this.db.staff(this.known(id));
  }

  async activity(
    id: string,
    query: {
      group?: ActivityGroup;
      who: ActivityWho;
      staffId?: string;
      from?: string;
      to?: string;
      page: number;
    },
  ): Promise<PlatformActivity> {
    const prefixes = query.group
      ? ACTIVITY_GROUPS[query.group]
      : Object.entries(ACTIVITY_GROUPS).flatMap(([group, list]) =>
          group === 'signins' ? [] : (list as readonly string[]),
        );
    const rows = await this.db.activity(
      this.known(id),
      {
        prefixes,
        who: query.who,
        staffId: query.staffId ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      PLATFORM_PAGE + 1,
      (query.page - 1) * PLATFORM_PAGE,
    );
    return {
      items: rows.slice(0, PLATFORM_PAGE),
      page: query.page,
      more: rows.length > PLATFORM_PAGE,
    };
  }

  /** Off or on. Turning off asks for the agency's address typed again. Nothing is deleted; on again undoes it. */
  async setStatus(
    operator: PlatformOperator,
    id: string,
    input: { status: 'active' | 'suspended'; reason: string; confirm?: string },
    requestId: string,
  ) {
    const agency = await this.db.agency(this.known(id));
    if (!agency) throw new AppError(404, 'AGENCY_NOT_FOUND');
    if (input.status === 'suspended' && input.confirm?.toLowerCase() !== agency.hostname)
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'confirm', code: 'mismatch' }],
      });
    await this.db.change(
      id,
      { status: input.status },
      {
        operatorId: operator.id,
        action: input.status === 'suspended' ? 'agency.suspended' : 'agency.activated',
        reason: input.reason,
        requestId,
      },
    );
    return (await this.db.agency(id))!;
  }

  async setChat(
    operator: PlatformOperator,
    id: string,
    input: { enabled: boolean; reason: string },
    requestId: string,
  ) {
    if (!(await this.db.agency(this.known(id)))) throw new AppError(404, 'AGENCY_NOT_FOUND');
    await this.db.change(
      id,
      { chat: input.enabled },
      {
        operatorId: operator.id,
        action: input.enabled ? 'agency.chat_on' : 'agency.chat_off',
        reason: input.reason,
        requestId,
      },
    );
    return (await this.db.agency(id))!;
  }

  /** Kept before a page that names people is shown: who opened it, and whether they searched it. */
  async listViewed(
    operator: PlatformOperator,
    id: string,
    list: 'clients' | 'leads',
    searched: boolean,
    requestId: string,
  ) {
    const action = list === 'clients' ? LIST_VIEWS[0] : LIST_VIEWS[1];
    await this.db.listViewed(this.known(id), operator.id, action, searched, requestId);
  }

  /** What about the money is worth a question, over every agency, newest first. It names clients, so it is logged. */
  async checks(operator: PlatformOperator, requestId: string): Promise<PlatformChecks> {
    const agencies: PlatformChecks['agencies'] = [];
    const items: PlatformCheck[] = [];
    for (const id of this.agencyIds) {
      const agency = await this.db.agency(id);
      if (!agency) continue;
      agencies.push({ id, name: agency.name });
      const found = await this.db.checks(id);
      if (found.some((item) => item.client))
        await this.listViewed(operator, id, 'clients', false, requestId);
      items.push(...found);
    }
    if (agencies.length > 1) items.sort((a, b) => (b.day ?? '9999').localeCompare(a.day ?? '9999'));
    return { percent: PLATFORM_SHARE_PERCENT, idleDays: IDLE_DAYS, agencies, items };
  }

  /** The month's account between an agency and us, to send to it. */
  async statement(id: string, query: { month?: string }): Promise<PlatformStatement> {
    const current = bdMonth(this.now());
    const month = query.month ?? current;
    if (month > current)
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'month', code: 'outOfRange' }],
      });
    const agency = await this.db.agency(this.known(id));
    if (!agency) throw new AppError(404, 'AGENCY_NOT_FOUND');
    return {
      agency: { id, name: agency.name, hostname: agency.hostname },
      month,
      percent: PLATFORM_SHARE_PERCENT,
      madeAt: this.now().toISOString(),
      running: month === current,
      ...statementOf(month, await this.db.payments(id), await this.db.settlements(id)),
    };
  }

  /** The panel's log. An opened receipt says whose it was; that names people, so such a look is kept as well. */
  async audit(
    operator: PlatformOperator,
    query: { agencyId?: string; kind?: AuditKind; operatorId?: string; page: number },
    requestId: string,
  ): Promise<PlatformAudit> {
    const { rows, operators } = await this.db.auditLog(
      {
        agencyId: query.agencyId ? this.known(query.agencyId) : null,
        kind: query.kind ?? 'done',
        operatorId: query.operatorId ?? null,
      },
      PLATFORM_PAGE + 1,
      (query.page - 1) * PLATFORM_PAGE,
    );
    const items = rows.slice(0, PLATFORM_PAGE);
    const names = new Map<string, string>();
    const people = new Map<string, PlatformPerson>();
    const codeOf = (item: PlatformAuditItem) =>
      item.action === 'payment.file_opened' ? item.reason?.split(' ')[0] : undefined;
    for (const id of new Set(items.map((item) => item.agency))) {
      if (!id) continue;
      names.set(id, (await this.db.agency(id))?.name ?? id);
      const codes = items
        .filter((item) => item.agency === id)
        .flatMap((item) => codeOf(item) ?? []);
      // An agency that was taken off the panel is no longer read.
      if (codes.length === 0 || !this.agencyIds.includes(id)) continue;
      await this.listViewed(operator, id, 'clients', false, requestId);
      for (const person of await this.db.people(id, codes))
        people.set(`${id} ${person.memberCode}`, person);
    }
    return {
      items: items.map((item) => ({
        ...item,
        agency: item.agency && (names.get(item.agency) ?? null),
        client: people.get(`${item.agency} ${codeOf(item)}`) ?? null,
      })),
      operators,
      page: query.page,
      more: rows.length > PLATFORM_PAGE,
    };
  }

  private async read(id: string, month: string): Promise<PlatformAgencyDetail | null> {
    const summary = await this.db.summary(id, month, MONTHS);
    if (!summary) return null;
    const { agency, latest } = summary;
    const kept = (await this.db.settlements(id)).filter((row) => !row.cancelled);
    const months = summary.months.map((row) => ({
      ...row,
      received: sumOf(kept.filter((paid) => paid.paidOn.startsWith(row.month))),
    }));
    const received = sumOf(kept);
    const standing = {
      ...summary.standing,
      received,
      outstanding: summary.standing.share - received,
    };
    const current = months.at(-1)!;
    return {
      agency,
      month: current,
      before: months.find((row) => row.month === monthBefore(month, 1))!,
      standing,
      latest,
      percent: PLATFORM_SHARE_PERCENT,
      months,
      attention: attentionOf(agency, standing, this.now()),
    };
  }
  private known(id: string) {
    if (!this.agencyIds.includes(id)) throw new AppError(404, 'AGENCY_NOT_FOUND');
    return id;
  }
}
