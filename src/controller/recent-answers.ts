/** How long a public answer may be repeated without asking the database again. */
export const RECENT_MS = 30_000;

/**
 * Remembers an answer for a short while, so a crowd on the public site asks the database once and not once per
 * visitor. People who ask while the first answer is still on its way share it. A failure is never remembered.
 *
 * Only for what every visitor may see. It lives in this process: with a second API server a change made on one shows
 * on the other after `ttlMs`.
 */
export class RecentAnswers<T> {
  private readonly answers = new Map<string, { until: number; answer: Promise<T> }>();
  constructor(
    private readonly ttlMs: number = RECENT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string, ask: () => Promise<T>): Promise<T> {
    const known = this.answers.get(key);
    if (known && known.until > this.now()) return known.answer;
    const entry = { until: this.now() + this.ttlMs, answer: ask() };
    this.answers.set(key, entry);
    entry.answer.catch(() => {
      if (this.answers.get(key) === entry) this.answers.delete(key);
    });
    return entry.answer;
  }

  /** Forget everything: something was changed, and whoever changed it wants to see it now. */
  clear() {
    this.answers.clear();
  }
}
