import { randomBytes } from 'node:crypto';
import type { PlatformOperator } from '../bo/platform.js';
import { passwordMatchesEmail } from '../../bo/credentials.js';
import type { PlatformSessionRepository } from '../cache/platform-session-repository.js';
import type { ThrottleRepository } from '../../cache/repository/throttle-repository.js';
import type { PlatformDbService } from '../db/platform-db-service.js';
import { AppError } from '../../exception/app-error.js';
import type { PasswordHasher } from '../../security/password-hasher.js';
import { digest } from '../../security/secret-box.js';

const MAX_WRONG = 5;
const PAUSE_SECONDS = 900;
/** A session nobody uses ends after an hour. */
const IDLE_SECONDS = 3600;

const secret = () => randomBytes(32).toString('base64url');

/**
 * Signing in to the platform owners' panel with an email and a password. Apart from every agency sign-in: other people,
 * other sessions, another cookie, another address.
 */
export class PlatformAuthProcess {
  constructor(
    private readonly db: Pick<
      PlatformDbService,
      'operatorByEmail' | 'operatorById' | 'signedIn' | 'setPassword'
    >,
    private readonly sessions: Pick<
      PlatformSessionRepository,
      'put' | 'get' | 'touch' | 'remove' | 'removeAll'
    >,
    private readonly throttle: Pick<ThrottleRepository, 'peek' | 'hit' | 'clear'>,
    private readonly hasher: Pick<PasswordHasher, 'hash' | 'verify' | 'verifyAgainstNothing'>,
    private readonly sessionSeconds: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The answer to a wrong email and to a wrong password is the same, in words and in time. */
  async login(input: { email: string; password: string }, requestId: string) {
    const operator = await this.guarded(`password:${digest(input.email)}`, async () => {
      const found = await this.db.operatorByEmail(input.email);
      const right = found
        ? await this.hasher.verify(input.password, found.passwordHash)
        : await this.hasher.verifyAgainstNothing(input.password);
      if (!found || !right) throw new AppError(401, 'INVALID_CREDENTIALS');
      return found;
    });
    await this.db.signedIn(operator.id, requestId);
    return { sessionId: await this.open(operator.id), operator: this.plain(operator) };
  }

  /** Who is signed in. Read fresh every time: a person turned off is out at once. */
  async authenticate(id: string): Promise<PlatformOperator> {
    const session = await this.sessions.get(digest(id));
    if (!session) throw new AppError(401, 'SESSION_INVALID');
    const operator = await this.db.operatorById(session.operatorId);
    if (!operator) throw new AppError(401, 'SESSION_INVALID');
    await this.sessions.touch(digest(id), session, IDLE_SECONDS);
    return this.plain(operator);
  }

  async logout(id: string) {
    await this.sessions.remove(digest(id));
  }

  /** A new password ends every session of the person; the caller gets a new one. */
  async changePassword(
    operator: PlatformOperator,
    input: { currentPassword: string; newPassword: string },
    requestId: string,
  ) {
    const found = await this.db.operatorById(operator.id);
    if (!found) throw new AppError(401, 'SESSION_INVALID');
    await this.guarded(`password:${digest(found.email)}`, async () => {
      if (!(await this.hasher.verify(input.currentPassword, found.passwordHash)))
        throw new AppError(400, 'CURRENT_PASSWORD_WRONG');
    });
    if (passwordMatchesEmail(input.newPassword, found.email))
      throw new AppError(400, 'INVALID_REQUEST', {
        fields: [{ path: 'newPassword', code: 'tooWeak' }],
      });
    await this.db.setPassword(found.id, await this.hasher.hash(input.newPassword), requestId);
    await this.sessions.removeAll(found.id);
    return { sessionId: await this.open(found.id) };
  }
  private async open(operatorId: string) {
    const id = secret();
    await this.sessions.put(
      digest(id),
      { operatorId, expiresAt: Math.floor(this.now().getTime() / 1000) + this.sessionSeconds },
      IDLE_SECONDS,
    );
    return id;
  }

  private async guarded<T>(who: string, check: () => Promise<T>): Promise<T> {
    const counter = `platform:${who}`;
    const attempts = await this.throttle.peek(counter);
    if (attempts.count >= MAX_WRONG)
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', { retryAfter: attempts.retryAfter });
    let result: T;
    try {
      result = await check();
    } catch (error) {
      if (error instanceof AppError) await this.throttle.hit(counter, PAUSE_SECONDS);
      throw error;
    }
    await this.throttle.clear(counter);
    return result;
  }
  private plain({ id, email, displayName }: PlatformOperator): PlatformOperator {
    return { id, email, displayName };
  }
}
