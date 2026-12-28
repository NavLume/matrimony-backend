import { TurnstileVerifier } from '../security/turnstile.js';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError } from 'zod';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import type { AuthProcess } from '../process/auth-process.js';
import type { AccountAccessProcess } from '../process/account-access-process.js';
import type { GoogleAuthProcess } from '../process/google-auth-process.js';
import type { PhoneAuthProcess } from '../process/phone-auth-process.js';
import type { StaffInvitationProcess } from '../process/staff-invitation-process.js';
import type { RegistrationService } from '../service/registration-service.js';
import type { IdentityService } from '../service/identity-service.js';
import { bearerSchema, selfResponseSchema } from '../io/http/contracts.js';
import { accountResponse } from '../factory/account-response.js';
import { AppError } from '../exception/app-error.js';
import { registerAuthController } from './auth-controller.js';
import { registerProfileController } from './profile-controller.js';
import { registerCvController } from './cv-controller.js';
import {
  registerNotificationStream,
  type NotificationLive,
} from './notification-stream-controller.js';
import { registerPhotoController } from './photo-controller.js';
import { registerReviewController } from './review-controller.js';
import { registerClientController } from './client-controller.js';
import type { Principal } from '../bo/identity.js';
import { registerAgreementController } from './agreement-controller.js';
import { registerLegalController } from './legal-controller.js';
import { registerSiteContentController } from './site-content-controller.js';
import { registerShowcaseController } from './showcase-controller.js';
import { registerConsultationController } from './consultation-controller.js';
import { registerCampaignLinkController } from './campaign-link-controller.js';
import { registerMatchLinkController } from './match-link-controller.js';
import { registerBlogController } from './blog-controller.js';
import { registerPackageController } from './package-controller.js';
import { registerFaqController } from './faq-controller.js';
import { registerLeadReportController } from './lead-report-controller.js';
import { registerCoupleMatchController } from './couple-match-controller.js';
import { registerMatchRequestController } from './match-request-controller.js';
import { registerActivityController } from './activity-controller.js';
import { registerGuardianController } from './guardian-controller.js';
import { registerClientLoginController } from './client-login-controller.js';
import type { ClientLoginProcess } from '../process/client-login-process.js';
import type { AccountDeletionProcess } from '../process/account-deletion-process.js';
import type { PushProcess } from '../process/push-process.js';
import { registerPaymentController } from './payment-controller.js';
import { registerServiceTermsController } from './service-terms-controller.js';
import { registerJourneyController } from './journey-controller.js';
import { registerAttentionController } from './attention-controller.js';
import { registerPrivacyController } from './privacy-controller.js';
import { registerDeclineController } from './decline-controller.js';
import { registerMessagingController } from './messaging-controller.js';
import { registerFlagController } from './flag-controller.js';
import { registerFunnelController } from './funnel-controller.js';
import { registerIntroductionController } from './introduction-controller.js';
import { registerConcernController } from './concern-controller.js';
import { registerSettingsController } from './settings-controller.js';
import { registerMeetingController } from './meeting-controller.js';
import { registerVerificationController } from './verification-controller.js';
import { registerReportController } from './report-controller.js';
import { registerChatController } from './chat-controller.js';
import {
  guardPlatform,
  registerPlatformController,
  type PlatformRoutes,
} from '../super-admin/controller/platform-controller.js';
import { registerTrialController } from './trial-controller.js';
import { registerMobileController } from './mobile-controller.js';
import { registerDeviceAuthController } from './device-auth-controller.js';
import type { SiteContentService } from '../service/site-content-service.js';
import type { MobileService } from '../service/mobile-service.js';
import { registerCandidateController } from './candidate-controller.js';
import { registerMatchController } from './match-controller.js';
import { registerConnectionController } from './connection-controller.js';
import type { ConnectionService } from '../service/connection-service.js';
import type { MatchProcess } from '../process/match-process.js';
import type { CandidateService } from '../service/candidate-service.js';
import { registerStaffController } from './staff-controller.js';
import type { ReviewProcess } from '../process/review-process.js';
import type { ClientService } from '../service/client-service.js';
import type { PhotoProcess } from '../process/photo-process.js';
import type { CvProcess } from '../process/cv-process.js';
import { fieldProblems } from '../io/http/validation.js';
import type { ProfileService } from '../service/profile-service.js';
import type { Tenant } from '../bo/identity.js';
import './context.js';
import { RecentAnswers } from './recent-answers.js';
export interface AppDependencies {
  reviews: Pick<ReviewProcess, 'list' | 'pendingCount' | 'detail' | 'approve' | 'reject' | 'photo'>;
  clients: Pick<
    ClientService,
    | 'list'
    | 'detail'
    | 'create'
    | 'save'
    | 'submit'
    | 'requestEdit'
    | 'cancelPending'
    | 'changeStatus'
    | 'assign'
    | 'setStaffStatus'
    | 'setStaffBranch'
    | 'setStaffPhone'
    | 'handOver'
    | 'assignments'
    | 'listStaff'
    | 'steps'
  >;
  matches: Pick<MatchProcess, 'page' | 'detail' | 'photo'>;
  connections: Pick<
    ConnectionService,
    | 'send'
    | 'respond'
    | 'withdraw'
    | 'shareContact'
    | 'list'
    | 'notifications'
    | 'unreadCount'
    | 'markRead'
    | 'reviewQueue'
    | 'review'
    | 'reopen'
    | 'staffList'
    | 'staffRespond'
    | 'staffShareContact'
  >;
  candidates: Pick<
    CandidateService,
    | 'generate'
    | 'browse'
    | 'pick'
    | 'list'
    | 'settings'
    | 'saveSettings'
    | 'release'
    | 'remove'
    | 'readiness'
    | 'overrideReadiness'
    | 'pass'
    | 'passOwn'
    | 'passedOwn'
    | 'person'
    | 'fitCount'
    | 'seenOwn'
    | 'unpass'
  >;
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  auth: Pick<
    AuthProcess,
    | 'login'
    | 'bootstrap'
    | 'authenticate'
    | 'refresh'
    | 'logout'
    | 'toDevice'
    | 'refreshDevice'
    | 'logoutDevice'
  >;
  /** Undefined when Google sign-in is not configured. */
  google?: Pick<
    GoogleAuthProcess,
    'start' | 'complete' | 'pending' | 'link' | 'pendingSignup' | 'signup'
  >;
  /** Undefined when no SMS sender is configured. */
  phone?: Pick<PhoneAuthProcess, 'sendCode' | 'verifyCode' | 'pendingSignup' | 'signup'>;
  registrations: Pick<RegistrationService, 'signInMethods'>;
  access: Pick<
    AccountAccessProcess,
    | 'startRegistration'
    | 'previewRegistration'
    | 'verifyEmail'
    | 'requestPasswordReset'
    | 'resetPassword'
    | 'sendReauthCode'
    | 'startAddEmail'
    | 'confirmAddEmail'
    | 'confirmAddEmailCode'
    | 'requestPhoneReset'
    | 'resetPasswordByPhone'
    | 'changePassword'
  >;
  invitations: Pick<
    StaffInvitationProcess,
    'invite' | 'resend' | 'list' | 'revoke' | 'preview' | 'accept' | 'create'
  >;
  /** Undefined in tests that do not need it. */
  guardians?: Parameters<typeof registerGuardianController>[1];
  activity?: Parameters<typeof registerActivityController>[1];
  coupleMatches?: Parameters<typeof registerCoupleMatchController>[1];
  matchRequests?: Parameters<typeof registerMatchRequestController>[1];
  legal?: Parameters<typeof registerLegalController>[1];
  agreements?: Parameters<typeof registerAgreementController>[1] & {
    mustAgree(actor: {
      agencyId: string;
      accountId: string;
      role: Principal['role'];
    }): Promise<boolean>;
  };
  siteContent?: Parameters<typeof registerSiteContentController>[1] &
    Pick<SiteContentService, 'withStories'>;
  showcase?: Parameters<typeof registerShowcaseController>[1];
  showcaseProcess?: Parameters<typeof registerShowcaseController>[2];
  consultations?: Parameters<typeof registerConsultationController>[1];
  consultationProcess?: Parameters<typeof registerConsultationController>[2];
  campaignLinks?: Parameters<typeof registerCampaignLinkController>[1];
  matchLinks?: Parameters<typeof registerMatchLinkController>[1];
  matchLinkProcess?: Parameters<typeof registerMatchLinkController>[2];
  blog?: Parameters<typeof registerBlogController>[1];
  packages?: Parameters<typeof registerPackageController>[1];
  faq?: Parameters<typeof registerFaqController>[1];
  leadReports?: Parameters<typeof registerLeadReportController>[1];
  clientLogins?: Pick<
    ClientLoginProcess,
    'status' | 'grant' | 'revoke' | 'preview' | 'accept' | 'setLoginPhone'
  >;
  /** Undefined in tests that do not need it. */
  deletions?: Pick<AccountDeletionProcess, 'request' | 'own' | 'withdraw' | 'staffList' | 'decide'>;
  /** Undefined in tests that do not need it. */
  push?: Pick<PushProcess, 'register' | 'unregister'>;
  /** Undefined in tests that do not need it. */
  payments?: Parameters<typeof registerPaymentController>[1];
  serviceTerms?: Parameters<typeof registerServiceTermsController>[1];
  journey?: Parameters<typeof registerJourneyController>[1];
  attention?: Parameters<typeof registerAttentionController>[1];
  concerns?: Parameters<typeof registerConcernController>[1];
  privacy?: Parameters<typeof registerPrivacyController>[1];
  declines?: Parameters<typeof registerDeclineController>[1];
  messaging?: Parameters<typeof registerMessagingController>[1];
  flags?: Parameters<typeof registerFlagController>[1];
  funnel?: Parameters<typeof registerFunnelController>[1];
  introductions?: Parameters<typeof registerIntroductionController>[1];
  settings?: Parameters<typeof registerSettingsController>[1];
  verification?: Parameters<typeof registerVerificationController>[1];
  meetings?: Parameters<typeof registerMeetingController>[1];
  /** Undefined in tests that do not need it. */
  reports?: Parameters<typeof registerReportController>[1];
  /** Undefined in tests that do not need it. */
  chats?: Parameters<typeof registerChatController>[1];
  trials?: Parameters<typeof registerTrialController>[1];
  /** The platform owners' panel; its routes exist only when it is given and PLATFORM_HOST is set. */
  platform?: PlatformRoutes;
  /** Undefined in tests that do not need it. */
  mobile?: Pick<MobileService, 'agencyByCode' | 'versionStatus'>;
  identities: Pick<IdentityService, 'tenant'>;
  photos: Pick<
    PhotoProcess,
    | 'list'
    | 'upload'
    | 'remove'
    | 'makePrimary'
    | 'image'
    | 'personImage'
    | 'setPrivacy'
    | 'setVisibility'
  >;
  /** Live notifications: who to hear about and the unread count to send. */
  live: NotificationLive;
  cvs: Pick<
    CvProcess,
    'state' | 'upload' | 'remove' | 'review' | 'file' | 'fileOfConnection' | 'infoOfConnection'
  >;
  profiles: Pick<ProfileService, 'get' | 'save' | 'submit' | 'requestEdit' | 'cancelPending'>;
  /** Whether a client's mobile number was reached; the routes exist only when it is given. */
  phoneChecks?: Pick<ProfileService, 'phoneCheck' | 'confirmPhone' | 'person'>;
  ready: () => Promise<void>;
  /** How long a connection may sit idle before the server closes it; only tests change it. */
  connectionTimeoutMs?: number;
}
/** Requests a minute for one signed-in person across the routes with no limit of their own. */
const SIGNED_IN_MAX = 300;

/** Believe the nearest `count` machines in front of the API: 1 is the website's proxy alone. */
const trustFirst = (count: number) => (_address: string, hop: number) => hop < count;

export async function buildApp(deps: AppDependencies) {
  const { config } = deps;
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // Off unless the deployment names the proxies in front of the API (`TRUST_PROXY`); then `req.ip`
    // is the visitor's address as that proxy reports it, and nobody else can claim one.
    trustProxy:
      typeof config.TRUST_PROXY === 'number' ? trustFirst(config.TRUST_PROXY) : config.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
    requestTimeout: 15000,
    connectionTimeout: deps.connectionTimeoutMs ?? 15000,
    // A live notification stream never goes idle, so on shutdown it would hold the process until the
    // deadline. Closing every connection lets a restart finish at once; the page reconnects.
    forceCloseConnections: true,
  });
  await app.register(cookie);
  await app.register(helmet, { referrerPolicy: { policy: 'no-referrer' } });
  await app.register(rateLimit, {
    redis: deps.redis,
    // A signed-in person is counted on their own, so thirty agents in one office, who all reach the
    // site from one address, do not use up each other's allowance. Everyone else (signing in,
    // registering, public pages) is counted by address. The sign-in check has already run when this
    // does, because a route's own hooks come after the app-wide ones.
    max: (req) => (req.principal ? SIGNED_IN_MAX : 120),
    timeWindow: 60000,
    skipOnError: false,
    keyGenerator: (req) =>
      req.principal
        ? `u:${req.principal.agencyId}:${req.principal.id}`
        : req.operator
          ? `platform:${req.operator.id}`
          : req.ip,
    nameSpace: 'matrimony:rate:',
  });
  // The agency with its public words and stories, which every public page asks for (27 December 2026).
  const recentSites = new RecentAnswers<Tenant>();
  const siteOf = async (hostname: string): Promise<Tenant> => {
    const tenant = await deps.identities.tenant(hostname);
    if (!deps.siteContent) return tenant;
    return {
      ...tenant,
      publicConfig: await deps.siteContent.withStories(tenant.id, tenant.publicConfig),
    };
  };
  app.decorateRequest('tenant', null);
  app.decorateRequest('principal', null);
  app.decorateRequest('operator', null);
  app.decorateRequest('canonicalOrigin', '');
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id).header('cache-control', 'no-store');
    if (req.routeOptions.config.tenantRequired === false) return;
    if (req.routeOptions.config.platform && deps.platform)
      return void (await guardPlatform(req, config, deps.platform.auth));
    const host = req.headers.host?.toLowerCase();
    if (!host || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(host))
      throw new AppError(400, 'HOST_INVALID');
    const hostname = host.split(':')[0]!;
    if (config.NODE_ENV === 'production' && host !== hostname)
      throw new AppError(400, 'HOST_INVALID');
    // Everything but the public site's own page asks afresh, so an agency that is turned off is out at once.
    req.tenant = req.routeOptions.config.publicSite
      ? await recentSites.get(hostname, () => siteOf(hostname))
      : await deps.identities.tenant(hostname);
    req.canonicalOrigin = `${config.NODE_ENV === 'production' ? 'https' : 'http'}://${host}`;
    if (req.routeOptions.config.public === true) return;
    const parsed = bearerSchema.safeParse(req.headers.authorization);
    if (!parsed.success) throw new AppError(401, 'BEARER_TOKEN_REQUIRED');
    req.principal = await deps.auth.authenticate(req.tenant.id, parsed.data);
    const roles = req.routeOptions.config.roles;
    if (roles && !roles.includes(req.principal.role)) throw new AppError(403, 'ROLE_FORBIDDEN');
    // A member or guardian who has not agreed to the agency's current terms can only read who they are and agree.
    const path = req.routeOptions.url ?? '';
    if (
      deps.agreements &&
      path !== '/api/v1/me' &&
      path !== '/api/v1/me/agreements' &&
      !path.startsWith('/api/v1/auth/') &&
      (await deps.agreements.mustAgree({
        agencyId: req.tenant.id,
        accountId: req.principal.id,
        role: req.principal.role,
      }))
    )
      throw new AppError(403, 'AGREEMENT_REQUIRED');
  });
  // An admin (or the platform owners) changed something: the next visitor sees it, without waiting for the memory
  // to run out. Before the answer is sent, so the page the admin looks at next is already the new one.
  app.addHook('onSend', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    if (req.principal?.role !== 'admin' && !req.operator) return;
    recentSites.clear();
  });
  app.setErrorHandler((error, req, reply) => {
    const known = error instanceof AppError;
    const transport =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? Number(error.statusCode)
        : 0;
    const status = known
      ? error.status
      : error instanceof ZodError
        ? 400
        : transport >= 400 && transport < 500
          ? transport
          : 500;
    const code = known
      ? error.code
      : status === 400
        ? 'INVALID_REQUEST'
        : status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : status === 415
            ? 'UNSUPPORTED_MEDIA_TYPE'
            : status === 429
              ? 'RATE_LIMITED'
              : status < 500
                ? 'REQUEST_REJECTED'
                : 'INTERNAL_ERROR';
    if (status >= 500)
      req.log.error(
        { code, errorType: error instanceof Error ? error.name : 'Unknown' },
        'Request failed',
      );
    if (status === 401) reply.header('www-authenticate', 'Bearer');
    // A pause (too many attempts, too many emails) says how long to wait.
    if (known && typeof error.details?.retryAfter === 'number')
      reply.header('retry-after', String(error.details.retryAfter));
    const details = known
      ? error.details
      : error instanceof ZodError
        ? { fields: fieldProblems(error) }
        : undefined;
    return reply
      .code(status)
      .send({ error: { code, requestId: req.id, ...(details && { details }) } });
  });
  app.get(
    '/health/live',
    { config: { public: true, tenantRequired: false, rateLimit: false } },
    async () => ({ status: 'ok' }),
  );
  app.get(
    '/health/ready',
    { config: { public: true, tenantRequired: false, rateLimit: false } },
    async (_req, reply) => {
      try {
        await deps.ready();
        return { status: 'ready' };
      } catch {
        return reply.code(503).send({ status: 'unavailable' });
      }
    },
  );
  // Every page the website draws asks for the agency first. It is a cached read, so it gets a roomier
  // allowance than the usual 120 a minute: one address (an office, or the website's own server when no
  // visitor address is passed on) must not be able to take the whole site down by browsing.
  app.get(
    '/api/v1/public/tenant',
    {
      config: { public: true, publicSite: true, rateLimit: { max: 1200, timeWindow: 60000 } },
    },
    async (req) => ({
      id: req.tenant!.id,
      name: req.tenant!.name,
      locale: req.tenant!.locale,
      isTest: req.tenant!.isTest === true,
      content: req.tenant!.publicConfig,
    }),
  );
  app.get('/api/v1/me', { schema: { response: { 200: selfResponseSchema } } }, async (req) =>
    accountResponse(req.principal!),
  );
  // Cloudflare Turnstile on the buttons that send a code; off without its keys.
  const human = config.TURNSTILE_SECRET_KEY
    ? new TurnstileVerifier(config.TURNSTILE_SECRET_KEY, config.IO_TIMEOUT_MS)
    : undefined;
  registerAuthController(
    app,
    deps.auth,
    deps.google,
    deps.phone,
    deps.registrations,
    deps.access,
    deps.invitations,
    config,
    human,
  );
  registerProfileController(app, deps.profiles);
  registerPhotoController(app, deps.photos);
  registerCvController(app, deps.cvs);
  registerReviewController(app, deps.reviews);
  registerClientController(app, deps.clients, deps.phoneChecks);
  registerCandidateController(app, deps.candidates);
  registerMatchController(app, deps.matches);
  registerConnectionController(app, deps.connections);
  registerNotificationStream(app, deps.live);
  registerStaffController(app, deps.invitations);
  if (deps.clientLogins) registerClientLoginController(app, deps.clientLogins, config);
  if (deps.guardians) registerGuardianController(app, deps.guardians, config);
  if (deps.activity) registerActivityController(app, deps.activity);
  if (deps.coupleMatches) registerCoupleMatchController(app, deps.coupleMatches);
  if (deps.matchRequests) registerMatchRequestController(app, deps.matchRequests);
  if (deps.siteContent) registerSiteContentController(app, deps.siteContent);
  if (deps.showcase && deps.showcaseProcess)
    registerShowcaseController(app, deps.showcase, deps.showcaseProcess, human);
  if (deps.consultations && deps.consultationProcess)
    registerConsultationController(app, deps.consultations, deps.consultationProcess, human);
  if (deps.campaignLinks) registerCampaignLinkController(app, deps.campaignLinks);
  if (deps.matchLinks && deps.matchLinkProcess)
    registerMatchLinkController(app, deps.matchLinks, deps.matchLinkProcess);
  if (deps.blog) registerBlogController(app, deps.blog);
  if (deps.packages) registerPackageController(app, deps.packages);
  if (deps.faq) registerFaqController(app, deps.faq);
  if (deps.leadReports) registerLeadReportController(app, deps.leadReports);
  if (deps.legal) registerLegalController(app, deps.legal);
  if (deps.agreements) registerAgreementController(app, deps.agreements);
  if (deps.mobile) registerMobileController(app, deps.mobile);
  if (deps.payments) registerPaymentController(app, deps.payments);
  if (deps.serviceTerms) registerServiceTermsController(app, deps.serviceTerms);
  if (deps.journey) registerJourneyController(app, deps.journey);
  if (deps.attention) registerAttentionController(app, deps.attention);
  if (deps.concerns) registerConcernController(app, deps.concerns);
  if (deps.privacy) registerPrivacyController(app, deps.privacy);
  if (deps.declines) registerDeclineController(app, deps.declines);
  if (deps.messaging) registerMessagingController(app, deps.messaging);
  if (deps.flags) registerFlagController(app, deps.flags);
  if (deps.funnel) registerFunnelController(app, deps.funnel);
  if (deps.introductions) registerIntroductionController(app, deps.introductions);
  if (deps.settings) registerSettingsController(app, deps.settings);
  if (deps.verification) registerVerificationController(app, deps.verification);
  if (deps.meetings) registerMeetingController(app, deps.meetings);
  if (deps.reports) registerReportController(app, deps.reports);
  if (deps.chats) registerChatController(app, deps.chats);
  if (deps.trials) registerTrialController(app, deps.trials);
  if (deps.platform && config.PLATFORM_HOST) registerPlatformController(app, deps.platform, config);
  const pushDevices = deps.push;
  if (pushDevices) {
    const registration = z
      .object({
        platform: z.enum(['ios', 'android']),
        token: z.string().min(20).max(4096),
        locale: z.enum(['bn', 'en']).default('bn'),
      })
      .strict();
    // A phone registers after signing in. Any signed-in account may, staff included.
    app.post(
      '/api/v1/me/push-devices',
      { config: { rateLimit: { max: 30, timeWindow: 600000 } } },
      async (req, reply) => {
        await pushDevices.register(
          { agencyId: req.tenant!.id, accountId: req.principal!.id },
          registration.parse(req.body),
        );
        return reply.code(204).send();
      },
    );
    // And removes itself when the person signs out or turns notifications off.
    app.delete('/api/v1/me/push-devices', async (req, reply) => {
      const { token } = z
        .object({ token: z.string().min(20).max(4096) })
        .strict()
        .parse(req.body);
      await pushDevices.unregister(
        { agencyId: req.tenant!.id, accountId: req.principal!.id },
        token,
      );
      return reply.code(204).send();
    });
  }
  const deletions = deps.deletions;
  if (deletions) {
    const request = {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'requestedAt', 'decidedAt', 'declineReason'],
      properties: {
        status: { type: 'string' },
        requestedAt: { type: 'string' },
        decidedAt: { type: ['string', 'null'] },
        declineReason: { type: ['string', 'null'] },
      },
    } as const;
    // Members only. The password is asked again, and attempts share the sign-in pause. The request waits for the
    // member's agent or an admin; nothing changes for the member until then.
    app.post(
      '/api/v1/me/delete-account',
      {
        config: { roles: ['member'], rateLimit: { max: 5, timeWindow: 600000 } },
        schema: { response: { 202: request } },
      },
      async (req, reply) => {
        const { password } = z
          .object({ password: z.string().min(1).max(1024) })
          .strict()
          .parse(req.body);
        const result = await deletions.request(
          { agencyId: req.tenant!.id, accountId: req.principal!.id },
          password,
          req.id,
        );
        return reply.code(202).send(result);
      },
    );
    app.get(
      '/api/v1/me/delete-account',
      {
        config: { roles: ['member'] },
        schema: {
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['request'],
              properties: { request: { anyOf: [request, { type: 'null' }] } },
            },
          },
        },
      },
      async (req, reply) => {
        reply.header('cache-control', 'no-store');
        return {
          request: await deletions.own({ agencyId: req.tenant!.id, accountId: req.principal!.id }),
        };
      },
    );
    app.delete(
      '/api/v1/me/delete-account',
      { config: { roles: ['member'] } },
      async (req, reply) => {
        await deletions.withdraw(
          { agencyId: req.tenant!.id, accountId: req.principal!.id },
          req.id,
        );
        return reply.code(204).send();
      },
    );
    const staff = (req: {
      tenant: { id: string } | null;
      principal: { id: string; role: string } | null;
    }) => ({
      agencyId: req.tenant!.id,
      accountId: req.principal!.id,
      role: req.principal!.role,
    });
    app.get(
      '/api/v1/staff/deletion-requests',
      { config: { roles: ['admin', 'agent'] } },
      async (req, reply) => {
        const { state } = z
          .object({ state: z.enum(['pending', 'decided']).default('pending') })
          .parse(req.query);
        reply.header('cache-control', 'no-store');
        return { items: await deletions.staffList(staff(req), state) };
      },
    );
    const idParam = z.object({ id: z.uuid() });
    app.post(
      '/api/v1/staff/deletion-requests/:id/approve',
      { config: { roles: ['admin', 'agent'] } },
      async (req) => {
        const { id } = idParam.parse(req.params);
        return deletions.decide(staff(req), id, { approve: true }, req.id);
      },
    );
    app.post(
      '/api/v1/staff/deletion-requests/:id/decline',
      { config: { roles: ['admin', 'agent'] } },
      async (req) => {
        const { id } = idParam.parse(req.params);
        const { reason } = z
          .object({ reason: z.string().trim().min(5).max(300) })
          .strict()
          .parse(req.body);
        return deletions.decide(staff(req), id, { approve: false, reason }, req.id);
      },
    );
  }
  registerDeviceAuthController(app, deps.auth, deps.phone, deps.access);
  return app;
}
