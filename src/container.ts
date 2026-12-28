import type { AppConfig } from './config/env.js';
import type { Logger } from 'pino';
import { createDatabase } from './db/config/database.js';
import { PlatformRepository } from './super-admin/db/repository/platform-repository.js';
import { PlatformDbService } from './super-admin/db/platform-db-service.js';
import { PlatformSessionRepository } from './super-admin/cache/platform-session-repository.js';
import { PlatformAuthProcess } from './super-admin/process/platform-auth-process.js';
import { PlatformService } from './super-admin/service/platform-service.js';
import { TrialRepository } from './db/raw/repository/trial-repository.js';
import { TrialDbService } from './db/service/trial-db-service.js';
import { TrialProcess } from './process/trial-process.js';
import { TrialService } from './service/trial-service.js';
import { IdentityRepository } from './db/raw/repository/identity-repository.js';
import { IdentityDbService } from './db/service/identity-db-service.js';
import { EventRepository } from './db/raw/repository/event-repository.js';
import { EventDbService } from './db/service/event-db-service.js';
import { IdentityService } from './service/identity-service.js';
import { MobileService } from './service/mobile-service.js';
import { createRedis } from './cache/config/redis.js';
import { SessionRepository } from './cache/repository/session-repository.js';
import { AccessTokens, parseSigningKey } from './security/access-token.js';
import { PasswordHasher } from './security/password-hasher.js';
import { OneTimeTokenRepository } from './cache/repository/one-time-token-repository.js';
import { ThrottleRepository } from './cache/repository/throttle-repository.js';
import { ConsoleMailer, type Mailer } from './mail/mailer.js';
import { SmtpMailer } from './mail/smtp-mailer.js';
import { CredentialRepository } from './db/raw/repository/credential-repository.js';
import { CredentialDbService } from './db/service/credential-db-service.js';
import { CredentialService } from './service/credential-service.js';
import { AccountAccessProcess } from './process/account-access-process.js';
import { StaffInvitationProcess } from './process/staff-invitation-process.js';
import { ClientLoginProcess } from './process/client-login-process.js';
import { PaymentService } from './service/payment-service.js';
import { ServiceTermsService } from './service/service-terms-service.js';
import { PackageService } from './service/package-service.js';
import { FaqService } from './service/faq-service.js';
import { FaqDbService } from './db/service/faq-db-service.js';
import { FaqRepository } from './db/raw/repository/faq-repository.js';
import { PackageDbService } from './db/service/package-db-service.js';
import { PackageRepository } from './db/raw/repository/package-repository.js';
import { JourneyService } from './service/journey-service.js';
import { AttentionService } from './service/attention-service.js';
import { PrivacyService } from './service/privacy-service.js';
import { DeclineService } from './service/decline-service.js';
import { IntroductionService } from './service/introduction-service.js';
import { IntroductionDbService } from './db/service/introduction-db-service.js';
import { IntroductionRepository } from './db/raw/repository/introduction-repository.js';
import { DeclineDbService } from './db/service/decline-db-service.js';
import { DeclineRepository } from './db/raw/repository/decline-repository.js';
import { PrivacyDbService } from './db/service/privacy-db-service.js';
import { PrivacyRepository } from './db/raw/repository/privacy-repository.js';
import { SettingsService } from './service/settings-service.js';
import { SettingsDbService } from './db/service/settings-db-service.js';
import { SettingsRepository } from './db/raw/repository/settings-repository.js';
import { AttentionDbService } from './db/service/attention-db-service.js';
import { AttentionRepository } from './db/raw/repository/attention-repository.js';
import { JourneyDbService } from './db/service/journey-db-service.js';
import { JourneyRepository } from './db/raw/repository/journey-repository.js';
import { ServiceTermsDbService } from './db/service/service-terms-db-service.js';
import { ServiceTermsRepository } from './db/raw/repository/service-terms-repository.js';
import { AgreementService } from './service/agreement-service.js';
import { AgreementDbService } from './db/service/agreement-db-service.js';
import { AgreementRepository } from './db/raw/repository/agreement-repository.js';
import { LegalService } from './service/legal-service.js';
import { LegalDbService } from './db/service/legal-db-service.js';
import { LegalRepository } from './db/raw/repository/legal-repository.js';
import { PreviewRepository } from './cache/repository/preview-repository.js';
import { SiteContentService } from './service/site-content-service.js';
import { ShowcaseService } from './service/showcase-service.js';
import { ShowcaseDbService } from './db/service/showcase-db-service.js';
import { ShowcaseRepository } from './db/raw/repository/showcase-repository.js';
import { ShowcaseProcess } from './process/showcase-process.js';
import { ConsultationService } from './service/consultation-service.js';
import { ConsultationDbService } from './db/service/consultation-db-service.js';
import { ConsultationRepository } from './db/raw/repository/consultation-repository.js';
import { ConsultationProcess } from './process/consultation-process.js';
import { LeadEmailCodes } from './process/lead-email-codes.js';
import { CampaignLinkService } from './service/campaign-link-service.js';
import { MatchLinkService } from './service/match-link-service.js';
import { MatchLinkDbService } from './db/service/match-link-db-service.js';
import { MatchLinkRepository } from './db/raw/repository/match-link-repository.js';
import { MatchLinkProcess } from './process/match-link-process.js';
import { BlogService } from './service/blog-service.js';
import { BlogDbService } from './db/service/blog-db-service.js';
import { BlogRepository } from './db/raw/repository/blog-repository.js';
import { LeadReportService } from './service/lead-report-service.js';
import { LeadReportDbService } from './db/service/lead-report-db-service.js';
import { LeadReportRepository } from './db/raw/repository/lead-report-repository.js';
import { CampaignLinkDbService } from './db/service/campaign-link-db-service.js';
import { CampaignLinkRepository } from './db/raw/repository/campaign-link-repository.js';
import { SiteContentDbService } from './db/service/site-content-db-service.js';
import { SiteContentRepository } from './db/raw/repository/site-content-repository.js';
import { CoupleMatchService } from './service/couple-match-service.js';
import { MatchRequestService } from './service/match-request-service.js';
import { CoupleMatchDbService } from './db/service/couple-match-db-service.js';
import { CoupleMatchRepository } from './db/raw/repository/couple-match-repository.js';
import { ActivityService } from './service/activity-service.js';
import { ActivityRepository } from './db/raw/repository/activity-repository.js';
import { GuardianProcess } from './process/guardian-process.js';
import { GuardianService } from './service/guardian-service.js';
import { GuardianDbService } from './db/service/guardian-db-service.js';
import { GuardianRepository } from './db/raw/repository/guardian-repository.js';
import { MeetingService } from './service/meeting-service.js';
import { MeetingDbService } from './db/service/meeting-db-service.js';
import { MeetingRepository } from './db/raw/repository/meeting-repository.js';
import { VerificationService } from './service/verification-service.js';
import { VerificationDbService } from './db/service/verification-db-service.js';
import { VerificationRepository } from './db/raw/repository/verification-repository.js';
import { ReportService } from './service/report-service.js';
import { ChatService } from './service/chat-service.js';
import { ChatDbService } from './db/service/chat-db-service.js';
import { ChatRepository } from './db/raw/repository/chat-repository.js';
import { ReportRepository } from './db/raw/repository/report-repository.js';
import { PaymentDbService } from './db/service/payment-db-service.js';
import { PaymentRepository } from './db/raw/repository/payment-repository.js';
import { PushProcess } from './process/push-process.js';
import { NoticeEmailProcess } from './process/notice-email-process.js';
import { OutsideMessageProcess } from './process/outside-message-process.js';
import { NoticeEmailRepository } from './db/raw/repository/notice-email-repository.js';
import { NoticeEmailDbService } from './db/service/notice-email-db-service.js';
import { MessagingService } from './service/messaging-service.js';
import { FunnelService } from './service/funnel-service.js';
import { FunnelDbService } from './db/service/funnel-db-service.js';
import { FunnelRepository } from './db/raw/repository/funnel-repository.js';
import { MessagingDbService } from './db/service/messaging-db-service.js';
import { MessagingRepository } from './db/raw/repository/messaging-repository.js';
import { PushDbService } from './db/service/push-db-service.js';
import { PushRepository } from './db/raw/repository/push-repository.js';
import { ConsolePushSender } from './push/push-sender.js';
import { AccountDeletionProcess } from './process/account-deletion-process.js';
import { AccountDeletionDbService } from './db/service/account-deletion-db-service.js';
import { AccountDeletionRepository } from './db/raw/repository/account-deletion-repository.js';
import { ClientLoginService } from './service/client-login-service.js';
import { ClientLoginDbService } from './db/service/client-login-db-service.js';
import { ClientLoginRepository } from './db/raw/repository/client-login-repository.js';
import { StaffInvitationService } from './service/staff-invitation-service.js';
import { StaffInvitationDbService } from './db/service/staff-invitation-db-service.js';
import { StaffInvitationRepository } from './db/raw/repository/staff-invitation-repository.js';
import { GoogleAuthProcess } from './process/google-auth-process.js';
import { GoogleProvider } from './security/google-provider.js';
import { PhoneAuthProcess } from './process/phone-auth-process.js';
import { PhoneCodeRepository } from './cache/repository/phone-code-repository.js';
import { ConsoleSmsSender, type SmsSender } from './sms/sender.js';
import { SmsNetBdSender } from './sms/sms-net-bd-sender.js';
import { SecretBox } from './security/secret-box.js';
import { AuthProcess } from './process/auth-process.js';
import { createMongo } from './mongo/config/client.js';
import { MongoEventRepository } from './mongo/repository/event-repository.js';
import { MongoEventService } from './mongo/service/event-service.js';
import type { EventDocument } from './mongo/entity/workflow-event.js';
import { ProfileRepository } from './db/raw/repository/profile-repository.js';
import { ProfileDbService } from './db/service/profile-db-service.js';
import { ProfileService } from './service/profile-service.js';
import { PhotoRepository } from './db/raw/repository/photo-repository.js';
import { PhotoDbService } from './db/service/photo-db-service.js';
import { PhotoService } from './service/photo-service.js';
import { PhotoProcess } from './process/photo-process.js';
import { CvRepository } from './db/raw/repository/cv-repository.js';
import { CvDbService } from './db/service/cv-db-service.js';
import { CvService } from './service/cv-service.js';
import { CvProcess } from './process/cv-process.js';
import { processImage } from './security/image-processor.js';
import { createFileStorage } from './storage/config/storage.js';
import { RegistrationRepository } from './db/raw/repository/registration-repository.js';
import { RegistrationDbService } from './db/service/registration-db-service.js';
import { RegistrationService } from './service/registration-service.js';
import { detailsToProfileInput } from './bo/registration-details.js';
import { leadFromRegistration } from './bo/consultation.js';
import { ReviewRepository } from './db/raw/repository/review-repository.js';
import { ReviewDbService } from './db/service/review-db-service.js';
import { ReviewService } from './service/review-service.js';
import { ReviewProcess } from './process/review-process.js';
import { ClientRepository } from './db/raw/repository/client-repository.js';
import { ClientDbService } from './db/service/client-db-service.js';
import { ClientService } from './service/client-service.js';
import { CandidateRepository } from './db/raw/repository/candidate-repository.js';
import { CandidateDbService } from './db/service/candidate-db-service.js';
import { CandidateService } from './service/candidate-service.js';
import { MatchRepository } from './db/raw/repository/match-repository.js';
import { MatchDbService } from './db/service/match-db-service.js';
import { MatchService } from './service/match-service.js';
import { MatchProcess } from './process/match-process.js';
import { ConnectionRepository } from './db/raw/repository/connection-repository.js';
import { ConnectionDbService } from './db/service/connection-db-service.js';
import { ConnectionService } from './service/connection-service.js';
import type { ProfileActor } from './service/profile-service.js';
import { listenClientFor, NotificationHub } from './notify/notification-hub.js';
import { EventDeliveryProcess } from './process/event-delivery-process.js';
/** The console driver is for development only: the configuration refuses it in production. */
function createMailer(config: AppConfig): Mailer {
  if (config.MAIL_DRIVER === 'console')
    return new ConsoleMailer((text) =>
      process.stdout.write(`${text}
`),
    );
  return new SmtpMailer({
    host: config.SMTP_HOST!,
    port: config.SMTP_PORT,
    tls: config.SMTP_TLS,
    ...(config.SMTP_USER && config.SMTP_PASSWORD
      ? { user: config.SMTP_USER, password: config.SMTP_PASSWORD }
      : {}),
    from: config.MAIL_FROM!,
    timeoutMs: config.IO_TIMEOUT_MS * 2,
  });
}
export async function createApiContainer(config: AppConfig, logger: Logger) {
  const db = createDatabase(config, logger);
  const redis = createRedis(config, logger);
  try {
    await db.ready();
    await redis.connect();
    const storage = createFileStorage(config);
    const profiles = new ProfileService(
      new ProfileDbService(db, new ProfileRepository(), new EventRepository()),
    );
    const candidates = new CandidateService(
      new CandidateDbService(db, new CandidateRepository(), new EventRepository()),
      logger,
    );
    const connections = new ConnectionService(
      new ConnectionDbService(
        db,
        new ConnectionRepository(),
        new MatchRepository(),
        new CandidateRepository(),
        new EventRepository(),
      ),
    );
    // One database connection listens for every account's live notifications.
    const hub = new NotificationHub(listenClientFor(config.DATABASE_URL), logger);
    const identities = new IdentityService(
      new IdentityDbService(db, new IdentityRepository()),
      config.TENANT_HOSTS,
    );
    const box = new SecretBox(config.SESSION_ENCRYPTION_KEY);
    // The platform owners' panel: the one place that reads more than one agency.
    const platformDb = new PlatformDbService(
      db,
      new PlatformRepository(),
      new LeadReportRepository(),
    );
    const sessions = new SessionRepository(redis);
    const throttle = new ThrottleRepository(redis);
    const credentials = new CredentialService(
      new CredentialDbService(db, new CredentialRepository(), new EventRepository()),
      new PasswordHasher(),
      logger,
    );
    const accessTokens = new AccessTokens(parseSigningKey(config.AUTH_JWT_PRIVATE_KEY));
    const auth = new AuthProcess(
      credentials,
      accessTokens,
      sessions,
      identities,
      throttle,
      new EventDbService(db, new EventRepository()),
      {
        sessionTtl: config.SESSION_TTL_SECONDS,
        accessTtl: config.ACCESS_TOKEN_TTL_SECONDS,
        maxSessions: config.MAX_SESSIONS_PER_ACCOUNT,
        deviceSessionTtl: config.DEVICE_SESSION_TTL_SECONDS,
      },
    );
    const registrations = new RegistrationService(
      new RegistrationDbService(db, new RegistrationRepository(), new EventRepository()),
    );
    // The answers given while registering start the member's draft profile. A failure is logged and
    // never fails the registration: the account exists and My Profile can be filled in by hand.
    registrations.afterRegistered = async (agencyId, account, details) => {
      try {
        await profiles.save(
          { agencyId, accountId: account.id, role: 'member' },
          detailsToProfileInput(details, new Date(), account.displayName),
        );
      } catch {
        logger.warn({ code: 'REGISTRATION_PROFILE_FAILED' }, 'Could not start the draft profile');
      }
    };
    const oneTimeTokens = new OneTimeTokenRepository(redis);
    // The agency's own terms and privacy text; a registration records the version shown when the person agreed.
    const legal = new LegalService(
      new LegalDbService(db, new LegalRepository(), new EventRepository()),
    );
    const legalVersions = (agencyId: string) => legal.versions(agencyId);
    const agreements = new AgreementService(
      new AgreementDbService(db, new AgreementRepository(), new EventRepository()),
      legalVersions,
    );
    // The text-message gateway, when one is set up: sms.net.bd in production, the terminal in development.
    const smsSender: SmsSender | undefined =
      config.SMS_DRIVER === 'smsnetbd' && config.SMSNETBD_API_KEY
        ? new SmsNetBdSender(
            config.SMSNETBD_API_KEY,
            config.IO_TIMEOUT_MS,
            config.SMSNETBD_SENDER_ID,
          )
        : config.SMS_DRIVER === 'console'
          ? new ConsoleSmsSender((text) => process.stdout.write(`${text}\n`))
          : undefined;
    // Phone codes (registering, leads, a forgotten password without email) are on only with a gateway.
    const phone = smsSender
      ? new PhoneAuthProcess(
          smsSender,
          new PhoneCodeRepository(redis),
          throttle,
          oneTimeTokens,
          registrations,
          credentials,
          auth,
          box,
          logger,
          config.SMS_ALLOWED_COUNTRIES,
          legalVersions,
        )
      : undefined;
    const mailer = createMailer(config);
    const invitations = new StaffInvitationProcess(
      new StaffInvitationService(
        new StaffInvitationDbService(
          db,
          new StaffInvitationRepository(),
          new RegistrationRepository(),
          new EventRepository(),
        ),
      ),
      credentials,
      auth,
      throttle,
      mailer,
      logger,
    );
    const clientLogins = new ClientLoginProcess(
      new ClientLoginService(
        new ClientLoginDbService(
          db,
          new ClientLoginRepository(),
          new RegistrationRepository(),
          new EventRepository(),
        ),
        legalVersions,
      ),
      credentials,
      auth,
      throttle,
      mailer,
      // Email only (owner decision, 27 Nov 2026): texts are kept for one-time codes, so the link is never
      // sent by SMS, even once a provider is set up; a request for it answers 409 SMS_NOT_AVAILABLE.
      undefined,
      logger,
      // An admin changes a client's login number from the client's page (members cannot).
      registrations,
    );
    const guardians = new GuardianProcess(
      new GuardianService(
        new GuardianDbService(
          db,
          new GuardianRepository(),
          new RegistrationRepository(),
          new EventRepository(),
        ),
        undefined,
        undefined,
        legalVersions,
      ),
      credentials,
      auth,
      throttle,
      mailer,
      logger,
    );
    const access = new AccountAccessProcess(
      registrations,
      credentials,
      oneTimeTokens,
      throttle,
      sessions,
      auth,
      mailer,
      box,
      logger,
      phone,
      legalVersions,
    );
    // Sign-in with Google is on only when both settings are given.
    const google =
      config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET
        ? new GoogleAuthProcess(
            new GoogleProvider({
              clientId: config.GOOGLE_CLIENT_ID,
              clientSecret: config.GOOGLE_CLIENT_SECRET,
              timeoutMs: config.IO_TIMEOUT_MS,
            }),
            sessions,
            oneTimeTokens,
            registrations,
            credentials,
            auth,
            box,
            logger,
            legalVersions,
          )
        : undefined;
    await hub.start();
    const chats = new ChatService(
      new ChatDbService(db, new ChatRepository(), new EventRepository()),
    );
    const deletions = new AccountDeletionProcess(
      new AccountDeletionDbService(db, new AccountDeletionRepository()),
      auth,
      sessions,
      storage,
      new EventDbService(db, new EventRepository()),
      logger,
      chats,
    );
    // Push: phones may always register; a push is sent only where a sender is set up.
    const pushDb = new PushDbService(db, new PushRepository());
    const push = new PushProcess(
      pushDb,
      new ConsolePushSender((text) => process.stdout.write(`${text}\n`)),
      async (agencyId) => (await identities.tenantById(agencyId)).name,
      logger,
    );
    if (config.PUSH_DRIVER === 'console')
      hub.onAny((signal) => void push.dispatch(signal.agencyId, signal.accountId));
    // Texts outside the app (SMS): a member may choose them only where a sender is set up, so until a
    // provider is chosen these run against the development stub that prints each text in this terminal.
    const outside = new OutsideMessageProcess(
      new MessagingDbService(
        db,
        new MessagingRepository(),
        new SettingsRepository(),
        new EventRepository(),
      ),
      {
        sms: smsSender,
      },
      (agencyId) => identities.tenantById(agencyId),
      logger,
    );
    hub.onAny((signal) => void outside.dispatch(signal.agencyId, signal.accountId));
    // Emails about inbox lines (bo/notice-email.ts), sent on a timer in main.ts.
    const noticeEmails = new NoticeEmailProcess(
      new NoticeEmailDbService(db, new NoticeEmailRepository()),
      mailer,
      (agencyId) => identities.tenantById(agencyId),
      (hostname) =>
        config.NODE_ENV === 'production' ? `https://${hostname}` : `http://${hostname}:3000`,
      logger,
      config.NOTICE_EMAILS_PER_DAY,
    );
    const siteContent = new SiteContentService(
      new SiteContentDbService(db, new SiteContentRepository(), new EventRepository()),
      storage,
      undefined,
      undefined,
      new PreviewRepository(redis),
    );
    const showcaseService = new ShowcaseService(
      new ShowcaseDbService(
        db,
        new ShowcaseRepository(),
        new SiteContentRepository(),
        new EventRepository(),
      ),
    );
    const consultations = new ConsultationService(
      new ConsultationDbService(db, new ConsultationRepository(), new EventRepository()),
    );
    const matchLinks = new MatchLinkService(
      new MatchLinkDbService(
        db,
        new MatchLinkRepository(),
        new TrialRepository(),
        new EventRepository(),
      ),
    );
    // A registration by email is a lead from the moment the form is sent, even if the link is never opened.
    access.afterRegistrationStarted = async (context, input) => {
      const lead = leadFromRegistration(input);
      if (!lead) return;
      let ownHost: string | null = null;
      try {
        ownHost = new URL(context.origin).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        ownHost = null;
      }
      await consultations.registrationStarted(context.agencyId, lead, ownHost);
    };
    // Signing in again within the waiting time cancels a deletion.
    auth.afterSignIn = (agencyId, accountId) =>
      deletions.cancelOnSignIn(agencyId, accountId).catch(() => undefined);
    const payments = new PaymentService(
      new PaymentDbService(db, new PaymentRepository(), new EventRepository()),
      storage,
      logger,
    );
    // Match requests (16 December 2026): a confirmed payment can make a side ready, so the match is recorded at once.
    const matchRequests = new MatchRequestService(
      new CoupleMatchDbService(db, new CoupleMatchRepository(), new EventRepository()),
    );
    payments.onPaid((agencyId, profileId, correlationId) =>
      matchRequests.settleProfile(agencyId, profileId, correlationId),
    );
    return {
      config,
      logger,
      redis,
      identities,
      auth,
      access,
      invitations,
      clientLogins,
      guardians,
      mobile: new MobileService(identities, config, siteContent),
      deletions,
      push,
      reports: new ReportService(db, new ReportRepository()),
      chats,
      payments,
      matchRequests,
      settings: new SettingsService(
        new SettingsDbService(db, new SettingsRepository(), new EventRepository()),
      ),
      introductions: new IntroductionService(
        new IntroductionDbService(db, new IntroductionRepository()),
      ),
      funnel: new FunnelService(new FunnelDbService(db, new FunnelRepository())),
      messaging: new MessagingService(
        new MessagingDbService(
          db,
          new MessagingRepository(),
          new SettingsRepository(),
          new EventRepository(),
        ),
        () => outside.available(),
      ),
      outside,
      noticeEmails,
      declines: new DeclineService(new DeclineDbService(db, new DeclineRepository())),
      privacy: new PrivacyService(
        new PrivacyDbService(db, new PrivacyRepository(), new EventRepository()),
        deletions,
      ),
      // Concerns and fraud flags are switched off (owner decision, 13 December 2026): families call their adviser
      // instead, so their routes are not registered and answer 404. The code, tables and stored rows stay, so they
      // can be switched on again by passing `concerns` and `flags` here.
      attention: new AttentionService(new AttentionDbService(db, new AttentionRepository())),
      journey: new JourneyService(new JourneyDbService(db, new JourneyRepository())),
      trials: new TrialProcess(
        new TrialService(
          new TrialDbService(
            db,
            new TrialRepository(),
            new CandidateRepository(),
            new JourneyRepository(),
            new EventRepository(),
          ),
        ),
        storage,
      ),
      serviceTerms: new ServiceTermsService(
        new ServiceTermsDbService(db, new ServiceTermsRepository(), new EventRepository()),
      ),
      activity: new ActivityService(db, new ActivityRepository()),
      siteContent,
      showcase: showcaseService,
      showcaseProcess: new ShowcaseProcess(showcaseService, storage, phone),
      consultations,
      // A visitor abroad proves their email by a code (works without any SMS provider).
      consultationProcess: new ConsultationProcess(
        consultations,
        phone,
        new LeadEmailCodes(new PhoneCodeRepository(redis), throttle, box, mailer, logger),
      ),
      leadReports: new LeadReportService(new LeadReportDbService(db, new LeadReportRepository())),
      matchLinks,
      matchLinkProcess: new MatchLinkProcess(matchLinks, storage),
      campaignLinks: new CampaignLinkService(
        new CampaignLinkDbService(db, new CampaignLinkRepository(), new EventRepository()),
      ),
      blog: new BlogService(
        new BlogDbService(db, new BlogRepository(), new EventRepository()),
        storage,
      ),
      packages: new PackageService(
        new PackageDbService(db, new PackageRepository(), new EventRepository()),
      ),
      faq: new FaqService(new FaqDbService(db, new FaqRepository(), new EventRepository())),
      legal,
      agreements,
      coupleMatches: new CoupleMatchService(
        new CoupleMatchDbService(db, new CoupleMatchRepository(), new EventRepository()),
        undefined,
        undefined,
        storage,
      ),
      meetings: new MeetingService(
        new MeetingDbService(db, new MeetingRepository(), new EventRepository()),
      ),
      verification: new VerificationService(
        new VerificationDbService(db, new VerificationRepository(), new EventRepository()),
        storage,
        logger,
      ),
      google,
      phone,
      registrations,
      cvs: new CvProcess(
        new CvService(new CvDbService(db, new CvRepository(), new EventRepository())),
        storage,
        logger,
      ),
      photos: new PhotoProcess(
        new PhotoService(new PhotoDbService(db, new PhotoRepository(), new EventRepository())),
        storage,
        processImage,
        logger,
      ),
      profiles,
      phoneChecks: profiles,
      reviews: new ReviewProcess(
        new ReviewService(
          new ReviewDbService(
            db,
            new ReviewRepository(),
            new ProfileRepository(),
            new EventRepository(),
          ),
        ),
        storage,
        candidates,
        logger,
      ),
      candidates,
      connections,
      live: {
        subscribe: (agencyId: string, accountId: string, listener: () => void) =>
          hub.subscribe(agencyId, accountId, () => listener()),
        unread: (actor: ProfileActor) => connections.unreadCount(actor),
      },
      matches: new MatchProcess(
        new MatchService(new MatchDbService(db, new MatchRepository(), new CandidateRepository())),
        storage,
      ),
      clients: new ClientService(
        new ClientDbService(db, new ClientRepository(), new EventRepository()),
        profiles,
      ),
      /** The same job, skipped (with `off` as its answer) for an agency the platform has turned off. */
      whenOn:
        <R>(job: (agencyId: string, correlationId: string) => Promise<R>, off: R) =>
        async (agencyId: string, correlationId = ''): Promise<R> =>
          (await identities.isOn(agencyId)) ? job(agencyId, correlationId) : off,
      platform: config.PLATFORM_HOST
        ? {
            auth: new PlatformAuthProcess(
              platformDb,
              new PlatformSessionRepository(redis),
              throttle,
              new PasswordHasher(),
              config.SESSION_TTL_SECONDS,
            ),
            service: new PlatformService(
              platformDb,
              [...new Set(Object.values(config.TENANT_HOSTS))],
              storage,
            ),
          }
        : undefined,
      ready: async () => {
        await db.ping();
        await redis.ping();
      },
      close: async () => {
        await hub.stop();
        await access.idle();
        await invitations.idle();
        await clientLogins.idle();
        await guardians.idle();
        await phone?.idle();
        redis.disconnect();
        await db.close();
      },
    };
  } catch (error) {
    redis.disconnect();
    await db.close();
    throw error;
  }
}
export async function createWorkerContainer(config: AppConfig, logger: Logger) {
  const db = createDatabase(config, logger);
  const mongo = createMongo(config);
  try {
    await db.ready();
    await mongo.connect();
    const repository = new MongoEventRepository(
      mongo.db(config.MONGO_DATABASE).collection<EventDocument>('workflow_events'),
    );
    await repository.ready();
    return {
      delivery: new EventDeliveryProcess(
        new EventDbService(db, new EventRepository()),
        new MongoEventService(repository),
        logger,
        config.EVENT_MAX_ATTEMPTS,
      ),
      close: async () => {
        await mongo.close();
        await db.close();
      },
    };
  } catch (error) {
    await mongo.close();
    await db.close();
    throw error;
  }
}
