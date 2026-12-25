import type { Logger } from 'pino';

export const NOTICE_EMAIL_EVERY_MS = 60 * 1000;

/** Emails what waits in people's inboxes, every minute. A failed round is logged and tried again at the next tick. */
export function startNoticeEmails(
  notices: { round(agencyId: string): Promise<number> },
  agencies: readonly string[],
  logger: Logger,
  everyMs: number = NOTICE_EMAIL_EVERY_MS,
): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const agencyId of agencies) {
        try {
          const sent = await notices.round(agencyId);
          if (sent > 0) logger.info({ agencyId, sent }, 'Notice emails sent');
        } catch {
          logger.error({ agencyId, code: 'NOTICE_EMAIL_ROUND_FAILED' }, 'Notice emails failed');
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
