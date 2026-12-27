import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/exception/app-error.js';
import { IMAGES_AT_ONCE, workQueue } from '../src/security/image-queue.js';

/** Work that ends when told to. */
function task() {
  let end!: () => void;
  const done = new Promise<void>((resolve) => (end = resolve));
  return { done, end };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

await test('only so many run together; the rest follow in the order they came', async () => {
  const queue = workQueue(2, 1000);
  const tasks = Array.from({ length: 5 }, task);
  const started: number[] = [];
  const all = tasks.map((one, i) =>
    queue(async () => {
      started.push(i);
      await one.done;
      return i;
    }),
  );
  await settle();
  assert.deepEqual(started, [0, 1]);
  tasks[1]!.end();
  await settle();
  assert.deepEqual(started, [0, 1, 2]);
  for (const one of tasks) one.end();
  assert.deepEqual(await Promise.all(all), [0, 1, 2, 3, 4]);
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
});

await test('a failure passes on and frees the place', async () => {
  const queue = workQueue(1, 1000);
  await assert.rejects(
    queue(async () => {
      throw new Error('damaged');
    }),
    /damaged/,
  );
  assert.equal(await queue(async () => 'next'), 'next');
});

await test('one that waited too long is refused without starting, and the queue goes on', async () => {
  const queue = workQueue(1, 20);
  const slow = task();
  const first = queue(() => slow.done);
  let ran = false;
  await assert.rejects(
    queue(async () => {
      ran = true;
    }),
    (error) => error instanceof AppError && error.status === 503 && error.code === 'IMAGE_BUSY',
  );
  slow.end();
  await first;
  assert.equal(ran, false);
  assert.equal(await queue(async () => 'after'), 'after');
});

await test('two pictures at once', () => assert.equal(IMAGES_AT_ONCE, 2));
