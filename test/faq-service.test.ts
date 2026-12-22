import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowEvent } from '../src/bo/event.js';
import {
  faqItemInputSchema,
  faqTopicInputSchema,
  isFullOrder,
  publicFaq,
  type FaqItemInput,
  type FaqTopic,
} from '../src/bo/faq.js';
import type { FaqUnit } from '../src/db/service/faq-db-service.js';
import { AppError } from '../src/exception/app-error.js';
import { FaqService } from '../src/service/faq-service.js';

const AGENCY = '11111111-1111-4111-8111-111111111111';
const admin = {
  agencyId: AGENCY,
  accountId: '22222222-2222-4222-8222-222222222222',
  role: 'admin' as const,
};
const agent = {
  ...admin,
  accountId: '33333333-3333-4333-8333-333333333333',
  role: 'agent' as const,
};

const text = (en: string) => ({ bn: `${en} (bn)`, en });

interface TopicRow {
  id: string;
  icon: FaqTopic['icon'];
  title: { bn: string; en: string };
  position: number;
  removed: boolean;
}
interface ItemRow {
  id: string;
  topicId: string;
  question: { bn: string; en: string };
  answer: { bn: string; en: string };
  visible: boolean;
  position: number;
  removed: boolean;
}

/** An in-memory FAQ with two topics: A (two questions, one hidden) and B (empty). */
function setup() {
  let seq = 0;
  const id = () => `a0000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const topics: TopicRow[] = [
    { id: id(), icon: 'building', title: text('About'), position: 1, removed: false },
    { id: id(), icon: 'receipt', title: text('Fees'), position: 2, removed: false },
  ];
  const [A, B] = topics as [TopicRow, TopicRow];
  const items: ItemRow[] = [
    {
      id: id(),
      topicId: A.id,
      question: text('Q1'),
      answer: text('A1'),
      visible: true,
      position: 1,
      removed: false,
    },
    {
      id: id(),
      topicId: A.id,
      question: text('Q2'),
      answer: text('A2'),
      visible: false,
      position: 2,
      removed: false,
    },
  ];
  const events: WorkflowEvent[] = [];
  const live = <T extends { removed: boolean; position: number }>(rows: T[]) =>
    rows.filter((row) => !row.removed).sort((a, b) => a.position - b.position);
  const unit: FaqUnit = {
    topics: async () =>
      live(topics).map((topic) => ({
        id: topic.id,
        icon: topic.icon,
        title: topic.title,
        items: live(items.filter((item) => item.topicId === topic.id)).map((item) => ({
          id: item.id,
          question: item.question,
          answer: item.answer,
          visible: item.visible,
        })),
      })),
    insertTopic: async (_agency, input, position) => {
      const row = { id: id(), ...input, position, removed: false };
      topics.push(row);
      return row.id;
    },
    updateTopic: async (_agency, topicId, input) => {
      const row = topics.find((topic) => topic.id === topicId && !topic.removed);
      if (!row) return false;
      Object.assign(row, input);
      return true;
    },
    removeTopic: async (_agency, topicId) => {
      const row = topics.find((topic) => topic.id === topicId && !topic.removed);
      if (row) row.removed = true;
      return Boolean(row);
    },
    setTopicPosition: async (_agency, topicId, position) => {
      topics.find((topic) => topic.id === topicId)!.position = position;
    },
    lockTopic: async (_agency, topicId) =>
      topics.some((topic) => topic.id === topicId && !topic.removed),
    itemTopic: async (_agency, itemId) =>
      items.find((item) => item.id === itemId && !item.removed)?.topicId ?? null,
    lastItemPosition: async (_agency, topicId) =>
      live(items.filter((item) => item.topicId === topicId)).reduce(
        (max, item) => Math.max(max, item.position),
        0,
      ),
    insertItem: async (_agency, input, position) => {
      const row = { id: id(), ...input, position, removed: false };
      items.push(row);
      return row.id;
    },
    updateItem: async (_agency, itemId, input, position) => {
      const row = items.find((item) => item.id === itemId && !item.removed);
      if (!row) return false;
      Object.assign(row, input, position === null ? {} : { position });
      return true;
    },
    removeItem: async (_agency, itemId) => {
      const row = items.find((item) => item.id === itemId && !item.removed);
      if (row) row.removed = true;
      return Boolean(row);
    },
    setItemPosition: async (_agency, itemId, position) => {
      items.find((item) => item.id === itemId)!.position = position;
    },
    appendEvent: async (event) => {
      events.push(event);
    },
  };
  const service = new FaqService({ inTransaction: async (_agency, work) => work(unit) });
  return { service, A, B, items, events };
}

const input = (topicId: string, extra: Partial<FaqItemInput> = {}): FaqItemInput => ({
  topicId,
  question: text('New question'),
  answer: text('New answer'),
  visible: true,
  ...extra,
});

const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === code;

await test('the public list shows only visible questions, and leaves out topics with none', async () => {
  const { service, A } = setup();
  const list = await service.publicList(AGENCY);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, A.id);
  assert.deepEqual(
    list[0]!.items.map((item) => item.question.en),
    ['Q1'],
  );
  assert.equal('visible' in list[0]!.items[0]!, false);
});

await test('only an admin reads or changes the list', async () => {
  const { service, A } = setup();
  await assert.rejects(service.adminList(agent), refused(403, 'ROLE_FORBIDDEN'));
  await assert.rejects(service.createItem(agent, input(A.id), 'c'), refused(403, 'ROLE_FORBIDDEN'));
  assert.equal((await service.adminList(admin)).length, 2);
});

await test('a new question goes to the end of its topic and is recorded', async () => {
  const { service, B, events } = setup();
  const list = await service.createItem(admin, input(B.id), 'corr');
  const fees = list.find((topic) => topic.id === B.id)!;
  assert.deepEqual(
    fees.items.map((item) => item.question.en),
    ['New question'],
  );
  assert.equal(events.at(-1)!.type, 'faq.item_created');
  assert.equal(events.at(-1)!.correlationId, 'corr');
  await assert.rejects(
    service.createItem(admin, input('b0000000-0000-4000-8000-000000000000'), 'c'),
    refused(404, 'FAQ_TOPIC_NOT_FOUND'),
  );
});

await test('moving a question to another topic puts it last there', async () => {
  const { service, A, B, items } = setup();
  await service.createItem(admin, input(B.id), 'c');
  const moved = items[0]!;
  const list = await service.updateItem(
    admin,
    moved.id,
    input(B.id, { question: text('Q1') }),
    'c',
  );
  assert.deepEqual(
    list.find((topic) => topic.id === B.id)!.items.map((item) => item.question.en),
    ['New question', 'Q1'],
  );
  assert.deepEqual(
    list.find((topic) => topic.id === A.id)!.items.map((item) => item.question.en),
    ['Q2'],
  );
  await assert.rejects(
    service.updateItem(admin, 'c0000000-0000-4000-8000-000000000000', input(A.id), 'c'),
    refused(404, 'FAQ_ITEM_NOT_FOUND'),
  );
});

await test('a topic with questions cannot be removed; an empty one can', async () => {
  const { service, A, B, events } = setup();
  await assert.rejects(service.removeTopic(admin, A.id, 'c'), refused(409, 'FAQ_TOPIC_NOT_EMPTY'));
  const list = await service.removeTopic(admin, B.id, 'c');
  assert.deepEqual(
    list.map((topic) => topic.id),
    [A.id],
  );
  assert.equal(events.at(-1)!.type, 'faq.topic_removed');
  await assert.rejects(service.removeTopic(admin, B.id, 'c'), refused(404, 'FAQ_TOPIC_NOT_FOUND'));
});

await test('a new order must name every topic, or every question of the topic, once', async () => {
  const { service, A, B, items } = setup();
  const reordered = await service.reorderTopics(admin, [B.id, A.id], 'c');
  assert.deepEqual(
    reordered.map((topic) => topic.id),
    [B.id, A.id],
  );
  await assert.rejects(service.reorderTopics(admin, [A.id], 'c'), refused(400, 'ORDER_MISMATCH'));
  await assert.rejects(
    service.reorderTopics(admin, [A.id, A.id], 'c'),
    refused(400, 'ORDER_MISMATCH'),
  );
  const [first, second] = items as [ItemRow, ItemRow];
  const list = await service.reorderItems(admin, A.id, [second.id, first.id], 'c');
  assert.deepEqual(
    list.find((topic) => topic.id === A.id)!.items.map((item) => item.question.en),
    ['Q2', 'Q1'],
  );
  await assert.rejects(
    service.reorderItems(admin, B.id, [first.id], 'c'),
    refused(400, 'ORDER_MISMATCH'),
  );
});

await test('the input rules: one language filled in, question and answer in the same language', () => {
  const topic = 'b0000000-0000-4000-8000-000000000001';
  assert.equal(
    faqTopicInputSchema.safeParse({ icon: 'route', title: { bn: 'সেবা' } }).success,
    true,
  );
  assert.equal(
    faqTopicInputSchema.safeParse({ icon: 'gold', title: { bn: 'সেবা' } }).success,
    false,
  );
  assert.equal(faqTopicInputSchema.safeParse({ icon: 'route', title: {} }).success, false);
  const ok = { topicId: topic, question: { bn: 'প্রশ্ন' }, answer: { bn: 'উত্তর' }, visible: true };
  assert.equal(faqItemInputSchema.safeParse(ok).success, true);
  assert.equal(
    faqItemInputSchema.safeParse({ ...ok, answer: { en: 'Answer only in English' } }).success,
    false,
  );
  assert.equal(
    faqItemInputSchema.safeParse({ ...ok, answer: { bn: 'x'.repeat(3001) } }).success,
    false,
  );
});

await test('isFullOrder and publicFaq on their own', () => {
  assert.equal(isFullOrder(['a', 'b'], ['b', 'a']), true);
  assert.equal(isFullOrder(['a'], ['b', 'a']), false);
  assert.equal(isFullOrder(['a', 'c'], ['b', 'a']), false);
  assert.deepEqual(publicFaq([{ id: 't', icon: 'help', title: text('T'), items: [] }]), []);
});
