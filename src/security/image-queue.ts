import { AppError } from '../exception/app-error.js';

/** Pictures worked on at the same moment; the server has two processors and must keep answering everyone else. */
export const IMAGES_AT_ONCE = 2;
/**
 * The longest a picture waits for its turn. Past this the person is asked to try again (503), before the website
 * gives up on the call (30 s for an upload, `UPLOAD_TIMEOUT_MS` in the website), so nothing is saved behind their back.
 */
export const IMAGE_WAIT_MS = 20_000;

/**
 * A queue for heavy work: at most `atOnce` run together, the rest wait in the order they came, and one that waited
 * `waitMs` is refused without ever starting.
 */
export function workQueue(atOnce: number, waitMs: number) {
  let running = 0;
  const waiting: (() => void)[] = [];

  const turn = () =>
    new Promise<void>((resolve, reject) => {
      if (running < atOnce) {
        running += 1;
        return resolve();
      }
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(new AppError(503, 'IMAGE_BUSY'));
      }, waitMs);
      waiting.push(start);
    });

  return async <T>(work: () => Promise<T>): Promise<T> => {
    await turn();
    try {
      return await work();
    } finally {
      // The place goes straight to the next in line; only an empty line frees it.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/** The one queue every uploaded picture goes through. Never call it from work that is already inside it. */
export const inImageQueue = workQueue(IMAGES_AT_ONCE, IMAGE_WAIT_MS);
