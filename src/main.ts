import { loadConfig } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createApiContainer } from './container.js';
import { buildApp } from './controller/app.js';
import { startNightlyRefresh } from './scheduler/nightly-refresh-scheduler.js';
import { startReviewReminders } from './scheduler/review-reminder-scheduler.js';
import { startAccountErasure } from './scheduler/account-erasure-scheduler.js';
import { startMessageRounds } from './scheduler/message-scheduler.js';
import { startNoticeEmails } from './scheduler/notice-email-scheduler.js';
import { startChatMaintenance } from './scheduler/chat-maintenance-scheduler.js';
async function main() {
  const config = loadConfig();
  const logger = createLogger(config);
  const container = await createApiContainer(config, logger);
  // While the platform has an agency turned off, nothing is sent to its people and no new work is made for them. Erasing
  // accounts and old chats goes on: those are promises to people, not a service of the agency.
  const { whenOn } = container;
  try {
    const app = await buildApp(container);
    app.addHook('onClose', () => container.close());
    // Requests waiting for an agent's review are reminded about on a timer (after 2 days, then every 3).
    const stopReminders = startReviewReminders(
      { remindStale: whenOn((id, c) => container.connections.remindStale(id, c), 0) },
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
    );
    app.addHook('onClose', () => stopReminders());
    // The meeting reminder (the day before) and the texts held back at night are handled on a timer.
    const stopMessages = startMessageRounds(
      { remindUpcoming: whenOn((id) => container.meetings.remindUpcoming(id), 0) },
      { sweep: whenOn((id) => container.outside.sweep(id), 0) },
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
      undefined,
      // Website enquiries nobody called within the agency's time limit remind the agent, then the admins.
      { remindOverdue: whenOn((id, c) => container.consultations.remindOverdue(id, c), 0) },
      // Match requests whose two sides are ready are recorded.
      { settleAll: whenOn((id, c) => container.matchRequests.settleAll(id, c), 0) },
      // Membership packages near or past their end remind the agent and the client.
      { remindDue: whenOn((id, c) => container.packages.remindDue(id, c), 0) },
    );
    app.addHook('onClose', () => stopMessages());
    // Matches, proposals, payments, enquiries and reviews waiting in an inbox are emailed.
    const stopNotices = startNoticeEmails(
      { round: whenOn((id) => container.noticeEmails.round(id), 0) },
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
    );
    app.addHook('onClose', () => stopNotices());
    const stopErasure = startAccountErasure(
      container.deletions,
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
    );
    app.addHook('onClose', () => stopErasure());
    const stopChats = startChatMaintenance(
      container.chats,
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
    );
    app.addHook('onClose', () => stopChats());
    // Candidate lists are refreshed once a night, from 2 am Bangladesh time.
    const stopNightly = startNightlyRefresh(
      { refreshNightly: whenOn((id) => container.candidates.refreshNightly(id), null) },
      [...new Set(Object.values(config.TENANT_HOSTS))],
      logger,
    );
    app.addHook('onClose', () => stopNightly());
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => process.exit(1), 15000);
      deadline.unref();
      try {
        await app.close();
      } catch {
        logger.error({ code: 'SHUTDOWN_FAILED' }, 'Shutdown failed');
        process.exitCode = 1;
      } finally {
        clearTimeout(deadline);
      }
    };
    process.once('SIGTERM', () => void stop());
    process.once('SIGINT', () => void stop());
    await app.listen({ host: config.HOST, port: config.PORT });
  } catch (error) {
    await container.close();
    throw error;
  }
}
main().catch((error: unknown) => {
  if (error instanceof Error && error.message.startsWith('Invalid configuration:')) {
    process.stderr.write(`${error.message}\n`);
  }
  process.stderr.write('API startup failed. Check configuration and dependency availability.\n');
  process.exitCode = 1;
});
