import { isIP } from 'node:net';
import { z } from 'zod';
import { parseSigningKey } from '../security/access-token.js';

const integer = (value: number, min = 1, max = 65535) =>
  z.coerce.number().int().min(min).max(max).default(value);
const url = z.string().url();
const appVersion = z.string().regex(/^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/);
const tenantMap = z
  .string()
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Expected hostname-to-agency JSON' });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string().regex(/^[a-z0-9.-]+$/), z.uuid()))
  .refine((v) => Object.keys(v).length > 0);
/**
 * Whether a connection URL points at a service on this machine: `localhost`, a loopback address, or a
 * one-word name (a container on the private network, such as `postgres`). A dotted name or any other
 * address is somewhere else on a network and needs TLS.
 */
const isLocalService = (value: string): boolean => {
  const host = new URL(value).hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    /^[a-z][a-z0-9_-]*$/.test(host)
  );
};
const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: integer(3000),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
    DATABASE_URL: url,
    DB_POOL_MAX: integer(10, 1, 100),
    DB_CONNECT_TIMEOUT_MS: integer(5000),
    DB_STATEMENT_TIMEOUT_MS: integer(10000),
    DB_LOCK_TIMEOUT_MS: integer(3000),
    DB_SSL: z.enum(['disable', 'verify-full']).default('verify-full'),
    // The certificate of the authority that signed the database's certificate, as a file path. Needed for a managed database
    // whose authority is not in the system's list (DigitalOcean's, for example). Left out, the system's list is used.
    DB_CA_FILE: z.string().min(1).optional(),
    // The event copy in MongoDB is optional: the events are kept in the PostgreSQL outbox either way. Left out,
    // the worker does not start and nothing else changes; set it (and run the worker) to copy events to MongoDB.
    MONGO_URL: url.optional(),
    MONGO_DATABASE: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .default('matrimony_events'),
    MONGO_POOL_MAX: integer(5, 1, 50),
    IO_TIMEOUT_MS: integer(5000),
    REDIS_URL: url,
    TENANT_HOSTS: tenantMap,
    // The address of the platform owners' own panel (for example `console.example.com`). It must not be an agency's
    // address. Left out, the panel does not exist on this server.
    PLATFORM_HOST: z
      .string()
      .regex(/^[a-z0-9.-]+$/)
      .optional(),
    // The key that signs access tokens: an elliptic-curve P-256 private key in PKCS#8 PEM form.
    // Generate one with `npm run auth:keygen`. Keep it out of the repository.
    AUTH_JWT_PRIVATE_KEY: z.string().min(1),
    ACCESS_TOKEN_TTL_SECONDS: integer(600, 60, 3600),
    // The oldest sessions of an account are ended beyond this many.
    MAX_SESSIONS_PER_ACCOUNT: integer(10, 1, 50),
    // How account emails (verification, password reset) are delivered. `console` prints them in
    // the backend's terminal, for development only. `smtp` sends through any SMTP service.
    MAIL_DRIVER: z.enum(['console', 'smtp']).default('console'),
    MAIL_FROM: z
      .string()
      // `name@example.com` or `Display Name <name@example.com>`; no line breaks, so no header injection.
      .regex(/^([^<>\r\n@]+<[^<>\s@]+@[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+)$/)
      .optional(),
    SMTP_HOST: z.string().min(1).optional(),
    SMTP_PORT: integer(587),
    SMTP_TLS: z.enum(['starttls', 'implicit', 'none']).default('starttls'),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASSWORD: z.string().min(1).optional(),
    // The most emails about inbox lines (matches, proposals, payments; enquiries and reviews for staff) an agency sends
    // in a day. Registration and password links are not counted and share the mail account: leave room. 0 sends none.
    NOTICE_EMAILS_PER_DAY: integer(150, 0, 100000),
    // How the codes for phone sign-in are sent. `console` prints each text, with its code, in the
    // backend's terminal, for development only. Left out, phone sign-in is not offered. A real gateway
    // plugs into the SmsSender boundary; production refuses `console`.
    SMS_DRIVER: z.enum(['console', 'smsnetbd']).optional(),
    // sms.net.bd (Alpha SMS): the API key from its panel (API page). Needed with SMS_DRIVER=smsnetbd. The sender id is
    // only for an approved masking name; left out, the gateway's own number sends (non-masking).
    SMSNETBD_API_KEY: z.string().min(1).optional(),
    SMSNETBD_SENDER_ID: z.string().min(1).max(11).optional(),
    // How push notifications to the mobile app are sent. `console` prints each push in the terminal of
    // the backend, for development only. Left out, phones may register but nothing is sent. A real
    // gateway (Firebase Cloud Messaging) plugs into the PushSender boundary; production refuses `console`.
    PUSH_DRIVER: z.enum(['console']).optional(),
    // The countries whose numbers may be sent a code, as calling codes without the plus. Every text
    // costs money and an open "send" button is a way to run up the bill, so only Bangladesh (880) is
    // on by default. Add a code (for example `880,971`) to let members living abroad register.
    SMS_ALLOWED_COUNTRIES: z
      .string()
      .regex(/^[0-9]{1,4}(,[0-9]{1,4})*$/)
      .default('880')
      .transform((value) => value.split(',')),
    // Sign-in with Google. Both or neither: without them the Google button is not offered. Register
    // each agency's exact callback address (https://<host>/api/v1/auth/google/callback) with Google.
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    // Cloudflare Turnstile on the buttons that send a code (text message or email). Both or neither: without them
    // no check is made. The site key is public (the website reads it from /auth/methods); the secret never leaves here.
    TURNSTILE_SITE_KEY: z.string().min(1).optional(),
    TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
    // The mobile app's version rules, per platform (`major.minor.patch`). An app older than the minimum
    // is told to update; the latest is only a hint. The store addresses are where the update screen sends
    // people. Left out, every version is allowed.
    APP_MIN_VERSION_IOS: appVersion.default('0.0.0'),
    APP_MIN_VERSION_ANDROID: appVersion.default('0.0.0'),
    APP_LATEST_VERSION_IOS: appVersion.optional(),
    APP_LATEST_VERSION_ANDROID: appVersion.optional(),
    APP_STORE_URL_IOS: url.optional(),
    APP_STORE_URL_ANDROID: url.optional(),
    // Which machines in front of the API may say who the visitor really is (through `X-Forwarded-For`).
    // `false` (the default): nobody, the address is whoever connected. A number: that many proxies in
    // front (1 when only the website's proxy sits in front). Or a list of addresses and ranges
    // (`127.0.0.1,10.0.0.0/8`) of the proxies to believe. Never "trust everyone": a visitor could then
    // claim any address and walk around the request limits.
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((value, ctx): false | number | string[] => {
        const text = value.trim();
        if (text === '' || text === 'false') return false;
        if (/^[1-9]$/.test(text)) return Number(text);
        const entries = text.split(',').map((entry) => entry.trim());
        const valid = entries.every((entry) => {
          const [address, prefix, ...rest] = entry.split('/');
          const kind = isIP(address ?? '');
          if (kind === 0 || rest.length > 0) return false;
          if (prefix === undefined) return true;
          return /^[0-9]{1,3}$/.test(prefix) && Number(prefix) <= (kind === 4 ? 32 : 128);
        });
        if (!valid) {
          ctx.addIssue({
            code: 'custom',
            message: 'Expected false, a number from 1 to 9, or a list of addresses and ranges',
          });
          return z.NEVER;
        }
        return entries;
      }),
    // Production normally demands verified TLS to PostgreSQL, Redis and MongoDB. When all of them run on
    // the same machine (or the same private container network) and nothing is published to the
    // internet, set this to `true`: plain connections are then accepted, but only to `localhost`,
    // a loopback address or a one-word container name such as `postgres`. Any other host still needs TLS.
    ALLOW_PLAINTEXT_LOCAL_SERVICES: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    SESSION_ENCRYPTION_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/),
    SESSION_TTL_SECONDS: integer(28800, 300, 86400),
    // How long a mobile app stays signed in without signing in again (default 30 days).
    DEVICE_SESSION_TTL_SECONDS: integer(2592000, 3600, 7776000),
    WORKER_POLL_MS: integer(1000, 100),
    EVENT_MAX_ATTEMPTS: integer(12, 1, 100),
    // Where uploaded files (member photos) are kept. `local` is for development; `s3` works with
    // Amazon S3 and S3-compatible stores. Switching needs these values and no code change.
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().min(1).default('./storage'),
    S3_BUCKET: z.string().min(3).optional(),
    S3_REGION: z.string().min(1).default('us-east-1'),
    S3_ENDPOINT: url.optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  })
  .superRefine((c, ctx) => {
    try {
      parseSigningKey(c.AUTH_JWT_PRIVATE_KEY);
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_JWT_PRIVATE_KEY'],
        message: 'Expected an elliptic-curve P-256 private key in PKCS#8 PEM form',
      });
    }
    const protocols: [string, string, string[]][] = [
      ['DATABASE_URL', c.DATABASE_URL, ['postgres:', 'postgresql:']],
      ['REDIS_URL', c.REDIS_URL, ['redis:', 'rediss:']],
      ...(c.MONGO_URL
        ? [['MONGO_URL', c.MONGO_URL, ['mongodb:', 'mongodb+srv:']] as [string, string, string[]]]
        : []),
    ];
    for (const [field, value, allowed] of protocols) {
      if (!allowed.includes(new URL(value).protocol))
        ctx.addIssue({ code: 'custom', path: [field], message: 'Unsupported protocol' });
    }
    if (c.PLATFORM_HOST && c.TENANT_HOSTS[c.PLATFORM_HOST])
      ctx.addIssue({
        code: 'custom',
        path: ['PLATFORM_HOST'],
        message: "The platform's panel needs an address of its own, not an agency's",
      });
    if (Boolean(c.TURNSTILE_SITE_KEY) !== Boolean(c.TURNSTILE_SECRET_KEY))
      ctx.addIssue({
        code: 'custom',
        path: ['TURNSTILE_SECRET_KEY'],
        message: 'Set both the Turnstile site key and secret, or neither',
      });
    if (Boolean(c.GOOGLE_CLIENT_ID) !== Boolean(c.GOOGLE_CLIENT_SECRET))
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_CLIENT_SECRET'],
        message: 'Set both the Google client id and secret, or neither',
      });
    if (c.MAIL_DRIVER === 'smtp') {
      for (const [field, value] of [
        ['MAIL_FROM', c.MAIL_FROM],
        ['SMTP_HOST', c.SMTP_HOST],
      ] as const)
        if (!value)
          ctx.addIssue({ code: 'custom', path: [field], message: 'Required for smtp email' });
      if (Boolean(c.SMTP_USER) !== Boolean(c.SMTP_PASSWORD))
        ctx.addIssue({
          code: 'custom',
          path: ['SMTP_PASSWORD'],
          message: 'Set both the SMTP user and password, or neither',
        });
    }
    if (c.STORAGE_DRIVER === 's3') {
      if (!c.S3_BUCKET)
        ctx.addIssue({ code: 'custom', path: ['S3_BUCKET'], message: 'Required for s3 storage' });
      if (Boolean(c.S3_ACCESS_KEY_ID) !== Boolean(c.S3_SECRET_ACCESS_KEY))
        ctx.addIssue({
          code: 'custom',
          path: ['S3_SECRET_ACCESS_KEY'],
          message: 'Set both access keys or neither',
        });
    }
    // URL SSL flags can override pg's explicit ssl object. Use only DB_SSL.
    const database = new URL(c.DATABASE_URL);
    if (['sslmode', 'sslcert', 'sslkey', 'sslrootcert'].some((k) => database.searchParams.has(k)))
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'Configure TLS with DB_SSL, not URL flags',
      });
    if (c.NODE_ENV === 'production') {
      if (c.PUSH_DRIVER === 'console')
        ctx.addIssue({
          code: 'custom',
          path: ['PUSH_DRIVER'],
          message: 'Production needs a real push gateway, not the development console',
        });
      if (c.SMS_DRIVER === 'console')
        ctx.addIssue({
          code: 'custom',
          path: ['SMS_DRIVER'],
          message: 'Production needs a real SMS gateway, not the development console',
        });
      if (c.SMS_DRIVER === 'smsnetbd' && !c.SMSNETBD_API_KEY)
        ctx.addIssue({
          code: 'custom',
          path: ['SMSNETBD_API_KEY'],
          message: 'SMS_DRIVER=smsnetbd needs SMSNETBD_API_KEY',
        });
      if (c.MAIL_DRIVER !== 'smtp')
        ctx.addIssue({
          code: 'custom',
          path: ['MAIL_DRIVER'],
          message: 'Production needs a real email delivery service, not the development console',
        });
      if (c.SMTP_TLS === 'none')
        ctx.addIssue({
          code: 'custom',
          path: ['SMTP_TLS'],
          message: 'Production email must be encrypted',
        });
      if (c.STORAGE_DRIVER !== 's3')
        ctx.addIssue({
          code: 'custom',
          path: ['STORAGE_DRIVER'],
          message: 'Production needs shared storage (s3), not a local disk',
        });
      // TLS protects traffic that crosses a network. A service on this same machine (or its private
      // container network) is reached without leaving it, so the deployment may say so explicitly with
      // ALLOW_PLAINTEXT_LOCAL_SERVICES. Then plain connections are accepted only to such a host;
      // anything else (a managed database, another server) still needs verified TLS.
      const plainOk = (url: string) => c.ALLOW_PLAINTEXT_LOCAL_SERVICES && isLocalService(url);
      if (c.DB_SSL !== 'verify-full' && !plainOk(c.DATABASE_URL))
        ctx.addIssue({ code: 'custom', path: ['DB_SSL'], message: 'Verified TLS required' });
      if (!c.REDIS_URL.startsWith('rediss:') && !plainOk(c.REDIS_URL))
        ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'TLS required' });
      const mongoUrl = c.MONGO_URL;
      const mongo = mongoUrl ? new URL(mongoUrl) : undefined;
      const mongoTls =
        mongo?.protocol === 'mongodb+srv:' || mongo?.searchParams.get('tls') === 'true';
      if (
        mongoUrl &&
        mongo &&
        (!(mongoTls || plainOk(mongoUrl)) ||
          // Turning checks off on a TLS connection is never allowed, local or not.
          mongo.searchParams.has('tlsAllowInvalidCertificates') ||
          mongo.searchParams.has('tlsInsecure') ||
          mongo.searchParams.has('tlsAllowInvalidHostnames') ||
          ((mongo.searchParams.get('tls') === 'false' ||
            mongo.searchParams.get('ssl') === 'false') &&
            !plainOk(mongoUrl)))
      )
        ctx.addIssue({ code: 'custom', path: ['MONGO_URL'], message: 'Verified TLS required' });
    }
  });
export type AppConfig = z.infer<typeof schema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = schema.safeParse(env);
  if (!result.success)
    throw new Error(
      `Invalid configuration: ${[...new Set(result.error.issues.map((i) => i.path.join('.')))].join(', ')}`,
    );
  return Object.freeze(result.data);
}
