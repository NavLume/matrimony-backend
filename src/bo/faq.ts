import { z } from 'zod';

/**
 * Frequently asked questions on the public site (owner, 22 December 2026): the admin keeps topics and the questions
 * under them, in both languages, in their own order, and may hide a question without deleting it. The public page
 * shows the visible questions of every topic that has one.
 */
const fail = (key: string) => ({ error: key });

/** The pictures a topic may carry; the website draws each one. */
export const FAQ_ICONS = [
  'building',
  'route',
  'file',
  'receipt',
  'heart',
  'shield',
  'users',
  'calendar',
  'wallet',
  'help',
] as const;
export type FaqIcon = (typeof FAQ_ICONS)[number];

export const MAX_FAQ_TOPICS = 12;
export const MAX_FAQ_ITEMS = 100;

export type Localized = { bn: string; en: string };

/** A text in both languages; at least one must be filled in. */
const localized = (max: number) =>
  z
    .object(
      {
        bn: z.string(fail('invalid')).trim().max(max, fail('tooLong')).default(''),
        en: z.string(fail('invalid')).trim().max(max, fail('tooLong')).default(''),
      },
      fail('invalid'),
    )
    .strict()
    .refine((text) => text.bn !== '' || text.en !== '', fail('required'));

export const faqTopicInputSchema = z
  .object({
    icon: z.enum(FAQ_ICONS, fail('invalidOption')),
    title: localized(60),
  })
  .strict();
export type FaqTopicInput = z.output<typeof faqTopicInputSchema>;

export const faqItemInputSchema = z
  .object({
    topicId: z.uuid(fail('invalid')),
    question: localized(200),
    answer: localized(3000),
    visible: z.boolean(fail('invalid')),
  })
  .strict()
  .refine(
    (item) =>
      (item.question.bn !== '' && item.answer.bn !== '') ||
      (item.question.en !== '' && item.answer.en !== ''),
    { ...fail('sameLanguage'), path: ['answer'] },
  );
export type FaqItemInput = z.output<typeof faqItemInputSchema>;

export const faqOrderSchema = z
  .object({ ids: z.array(z.uuid(fail('invalid')), fail('invalid')).max(MAX_FAQ_ITEMS) })
  .strict();

export interface FaqItem {
  id: string;
  question: Localized;
  answer: Localized;
  visible: boolean;
}

export interface FaqTopic {
  id: string;
  icon: FaqIcon;
  title: Localized;
  items: FaqItem[];
}

export type PublicFaqItem = Omit<FaqItem, 'visible'>;
export interface PublicFaqTopic extends Omit<FaqTopic, 'items'> {
  items: PublicFaqItem[];
}

/** What the public page shows: visible questions only, and only topics that keep at least one. */
export function publicFaq(topics: FaqTopic[]): PublicFaqTopic[] {
  return topics
    .map((topic) => ({
      ...topic,
      items: topic.items
        .filter((item) => item.visible)
        .map(({ id, question, answer }) => ({ id, question, answer })),
    }))
    .filter((topic) => topic.items.length > 0);
}

/** True when `ids` names every one of `known` exactly once (a full new order). */
export function isFullOrder(ids: string[], known: string[]): boolean {
  const set = new Set(known);
  return (
    ids.length === known.length &&
    new Set(ids).size === ids.length &&
    ids.every((id) => set.has(id))
  );
}
