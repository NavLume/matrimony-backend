import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecentAnswers } from '../src/controller/recent-answers.js';

function counted(fail = false) {
  const state = { asked: 0, fail };
  return {
    state,
    ask: async () => {
      state.asked += 1;
      if (state.fail) throw new Error('down');
      return state.asked;
    },
  };
}

await test('a crowd asks once, and again only when the time is up', async () => {
  let now = 0;
  const recent = new RecentAnswers<number>(30_000, () => now);
  const { state, ask } = counted();
  assert.deepEqual(
    await Promise.all(Array.from({ length: 50 }, () => recent.get('a', ask))),
    Array(50).fill(1),
  );
  now = 29_999;
  assert.equal(await recent.get('a', ask), 1);
  now = 30_000;
  assert.equal(await recent.get('a', ask), 2);
  assert.equal(state.asked, 2);
});

await test('each key has its own answer, and clear forgets them all', async () => {
  const recent = new RecentAnswers<string>();
  assert.equal(await recent.get('a', async () => 'one'), 'one');
  assert.equal(await recent.get('b', async () => 'two'), 'two');
  recent.clear();
  assert.equal(await recent.get('a', async () => 'new'), 'new');
});

await test('a failure is not remembered', async () => {
  const recent = new RecentAnswers<number>();
  const { state, ask } = counted(true);
  await assert.rejects(recent.get('a', ask), /down/);
  state.fail = false;
  assert.equal(await recent.get('a', ask), 2);
});
