import type { Logger } from 'pino';
import { gather } from '../bo/notice-email.js';
import type { NoticeEmailDbService } from '../db/service/notice-email-db-service.js';
import type { Mailer } from '../mail/mailer.js';
import { noticeEmail } from '../mail/notice-email.js';

/** How many people one round looks at, so a backlog never makes a round long. */
const ROUND_LIMIT = 50;

/**
 * Emails people what waits in their inbox (see bo/notice-email.ts), on a timer. The daily limit keeps room in the mail
 * account for registration and password links, which matter more. The test agency sends none: its addresses are made up,
 * and mail that bounces harms the real agency's delivery. Never the address in the log.
 */
export class NoticeEmailProcess {
  private limitWarnedOn = '';

  constructor(
    private readonly db: Pick<
      NoticeEmailDbService,
      'waiting' | 'sentToday' | 'claim' | 'sent' | 'failed'
    >,
    private readonly mailer: Mailer,
    private readonly agency: (
      agencyId: string,
    ) => Promise<{ name: string; hostname: string; isTest?: boolean | undefined }>,
    private readonly originOf: (hostname: string) => string,
    private readonly logger: Logger,
    /** The most emails of this kind an agency sends in a day; 0 turns them off. */
    private readonly dailyLimit: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Sends what is due for an agency. Returns how many emails went. */
  async round(agencyId: string): Promise<number> {
    if (this.dailyLimit <= 0) return 0;
    const { name, hostname, isTest } = await this.agency(agencyId);
    if (isTest) return 0;
    const accounts = await this.db.waiting(agencyId, ROUND_LIMIT);
    if (accounts.length === 0) return 0;

    let left = this.dailyLimit - (await this.db.sentToday(agencyId));
    let sent = 0;
    for (const accountId of accounts) {
      if (left <= 0) {
        this.warnLimit(agencyId);
        break;
      }
      const taken = await this.db.claim(agencyId, accountId);
      if (!taken) continue;
      const items = gather(taken.lines);
      const kinds = items.map((item) => item.kind);
      try {
        await this.mailer.send(
          noticeEmail({
            to: taken.email,
            locale: taken.locale,
            agencyName: name,
            origin: this.originOf(hostname),
            items,
          }),
        );
      } catch {
        this.logger.error({ code: 'NOTICE_EMAIL_FAILED', agencyId }, 'A notice email was not sent');
        await this.db.failed(agencyId, accountId, kinds, taken.ids);
        continue;
      }
      await this.db.sent(agencyId, accountId, kinds);
      left -= 1;
      sent += 1;
    }
    return sent;
  }

  /** Once a day, so a full day does not fill the log. */
  private warnLimit(agencyId: string) {
    const day = this.now().toISOString().slice(0, 10);
    if (this.limitWarnedOn === day) return;
    this.limitWarnedOn = day;
    this.logger.warn(
      { code: 'NOTICE_EMAIL_LIMIT', agencyId, dailyLimit: this.dailyLimit },
      'The daily limit of notice emails is reached',
    );
  }
}
