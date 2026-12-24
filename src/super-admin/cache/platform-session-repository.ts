import type { Redis } from 'ioredis';
import { z } from 'zod';

const sessionSchema = z.object({
  operatorId: z.uuid(),
  /** Seconds since 1970; a session never outlives it, however much it is used. */
  expiresAt: z.number(),
});
export type PlatformSession = z.infer<typeof sessionSchema>;

/** Sessions of the platform owners' panel, apart from every agency session. */
export class PlatformSessionRepository {
  constructor(private readonly redis: Redis) {}
  private key(id: string) {
    return `matrimony:platform-session:${id}`;
  }
  private index(operatorId: string) {
    return `matrimony:platform-sessions:${operatorId}`;
  }
  private ttl(session: PlatformSession, idleSeconds: number) {
    return Math.max(1, Math.min(idleSeconds, Math.floor(session.expiresAt - Date.now() / 1000)));
  }
  async put(id: string, session: PlatformSession, idleSeconds: number) {
    await this.redis
      .multi()
      .set(this.key(id), JSON.stringify(session), 'EX', this.ttl(session, idleSeconds))
      .sadd(this.index(session.operatorId), id)
      .expire(this.index(session.operatorId), 86_400)
      .exec();
  }
  async get(id: string): Promise<PlatformSession | null> {
    const value = await this.redis.get(this.key(id));
    if (!value) return null;
    const session = sessionSchema.parse(JSON.parse(value));
    return session.expiresAt > Date.now() / 1000 ? session : null;
  }
  /** Used again: the idle clock starts over, up to the session's own end. Never brings an ended session back. */
  async touch(id: string, session: PlatformSession, idleSeconds: number) {
    await this.redis.expire(this.key(id), this.ttl(session, idleSeconds));
  }
  async remove(id: string) {
    await this.redis.del(this.key(id));
  }
  async removeAll(operatorId: string) {
    const ids = await this.redis.smembers(this.index(operatorId));
    await this.redis.del(this.index(operatorId), ...ids.map((id) => this.key(id)));
  }
}
