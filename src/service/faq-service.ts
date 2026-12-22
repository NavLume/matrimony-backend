import { randomUUID } from 'node:crypto';
import type { WorkflowEvent } from '../bo/event.js';
import {
  isFullOrder,
  MAX_FAQ_ITEMS,
  MAX_FAQ_TOPICS,
  publicFaq,
  type FaqItemInput,
  type FaqTopic,
  type FaqTopicInput,
  type PublicFaqTopic,
} from '../bo/faq.js';
import type { FaqDbService, FaqUnit } from '../db/service/faq-db-service.js';
import { AppError } from '../exception/app-error.js';
import type { ProfileActor } from './profile-service.js';

type EventType = Extract<
  WorkflowEvent['type'],
  | 'faq.topic_created'
  | 'faq.topic_updated'
  | 'faq.topic_removed'
  | 'faq.topics_reordered'
  | 'faq.item_created'
  | 'faq.item_updated'
  | 'faq.item_removed'
  | 'faq.items_reordered'
>;

/**
 * The public FAQ (owner, 22 December 2026). The admin keeps topics and their questions; every change returns the whole
 * list so the screen shows what was saved. Removing only hides a row; a topic with questions left in it cannot be
 * removed (409 FAQ_TOPIC_NOT_EMPTY), so a question is never lost by removing its topic.
 */
export class FaqService {
  constructor(
    private readonly db: Pick<FaqDbService, 'inTransaction'>,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
  ) {}

  async publicList(agencyId: string): Promise<PublicFaqTopic[]> {
    return this.db.inTransaction(agencyId, async (unit) => publicFaq(await unit.topics(agencyId)));
  }

  async adminList(actor: ProfileActor): Promise<FaqTopic[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, (unit) => unit.topics(actor.agencyId));
  }

  async createTopic(actor: ProfileActor, input: FaqTopicInput, correlationId: string) {
    return this.change(actor, async (unit) => {
      const topics = await unit.topics(actor.agencyId);
      if (topics.length >= MAX_FAQ_TOPICS) throw new AppError(409, 'FAQ_TOPIC_LIMIT');
      const id = await unit.insertTopic(actor.agencyId, input, topics.length + 1);
      return this.event('faq.topic_created', actor, id, correlationId);
    });
  }

  async updateTopic(actor: ProfileActor, id: string, input: FaqTopicInput, correlationId: string) {
    return this.change(actor, async (unit) => {
      if (!(await unit.updateTopic(actor.agencyId, id, input)))
        throw new AppError(404, 'FAQ_TOPIC_NOT_FOUND');
      return this.event('faq.topic_updated', actor, id, correlationId);
    });
  }

  async removeTopic(actor: ProfileActor, id: string, correlationId: string) {
    return this.change(actor, async (unit) => {
      if (!(await unit.lockTopic(actor.agencyId, id)))
        throw new AppError(404, 'FAQ_TOPIC_NOT_FOUND');
      if ((await unit.lastItemPosition(actor.agencyId, id)) > 0)
        throw new AppError(409, 'FAQ_TOPIC_NOT_EMPTY');
      await unit.removeTopic(actor.agencyId, id);
      return this.event('faq.topic_removed', actor, id, correlationId);
    });
  }

  /** A new order of the topics: every topic, each once (400 ORDER_MISMATCH otherwise). */
  async reorderTopics(actor: ProfileActor, ids: string[], correlationId: string) {
    return this.change(actor, async (unit) => {
      const topics = await unit.topics(actor.agencyId);
      if (
        !isFullOrder(
          ids,
          topics.map((topic) => topic.id),
        )
      )
        throw new AppError(400, 'ORDER_MISMATCH');
      for (const [index, id] of ids.entries())
        await unit.setTopicPosition(actor.agencyId, id, index + 1);
      return this.event('faq.topics_reordered', actor, null, correlationId);
    });
  }

  async createItem(actor: ProfileActor, input: FaqItemInput, correlationId: string) {
    return this.change(actor, async (unit) => {
      if (!(await unit.lockTopic(actor.agencyId, input.topicId)))
        throw new AppError(404, 'FAQ_TOPIC_NOT_FOUND');
      const topics = await unit.topics(actor.agencyId);
      const count = topics.reduce((sum, topic) => sum + topic.items.length, 0);
      if (count >= MAX_FAQ_ITEMS) throw new AppError(409, 'FAQ_ITEM_LIMIT');
      const last = await unit.lastItemPosition(actor.agencyId, input.topicId);
      const id = await unit.insertItem(actor.agencyId, input, last + 1);
      return this.event('faq.item_created', actor, id, correlationId);
    });
  }

  /** Saves a question; moving it to another topic puts it at the end of that topic. */
  async updateItem(actor: ProfileActor, id: string, input: FaqItemInput, correlationId: string) {
    return this.change(actor, async (unit) => {
      const current = await unit.itemTopic(actor.agencyId, id);
      if (!current) throw new AppError(404, 'FAQ_ITEM_NOT_FOUND');
      let position: number | null = null;
      if (current !== input.topicId) {
        if (!(await unit.lockTopic(actor.agencyId, input.topicId)))
          throw new AppError(404, 'FAQ_TOPIC_NOT_FOUND');
        position = (await unit.lastItemPosition(actor.agencyId, input.topicId)) + 1;
      }
      await unit.updateItem(actor.agencyId, id, input, position);
      return this.event('faq.item_updated', actor, id, correlationId);
    });
  }

  async removeItem(actor: ProfileActor, id: string, correlationId: string) {
    return this.change(actor, async (unit) => {
      if (!(await unit.removeItem(actor.agencyId, id)))
        throw new AppError(404, 'FAQ_ITEM_NOT_FOUND');
      return this.event('faq.item_removed', actor, id, correlationId);
    });
  }

  /** A new order of one topic's questions: every question of it, each once (400 ORDER_MISMATCH otherwise). */
  async reorderItems(actor: ProfileActor, topicId: string, ids: string[], correlationId: string) {
    return this.change(actor, async (unit) => {
      if (!(await unit.lockTopic(actor.agencyId, topicId)))
        throw new AppError(404, 'FAQ_TOPIC_NOT_FOUND');
      const topic = (await unit.topics(actor.agencyId)).find((item) => item.id === topicId);
      if (
        !topic ||
        !isFullOrder(
          ids,
          topic.items.map((item) => item.id),
        )
      )
        throw new AppError(400, 'ORDER_MISMATCH');
      for (const [index, id] of ids.entries())
        await unit.setItemPosition(actor.agencyId, id, index + 1);
      return this.event('faq.items_reordered', actor, topicId, correlationId);
    });
  }

  /** One admin change in one transaction: the change, its event, then the list as it now stands. */
  private async change(
    actor: ProfileActor,
    work: (unit: FaqUnit) => Promise<WorkflowEvent>,
  ): Promise<FaqTopic[]> {
    this.admin(actor);
    return this.db.inTransaction(actor.agencyId, async (unit) => {
      await unit.appendEvent(await work(unit));
      return unit.topics(actor.agencyId);
    });
  }

  private admin(actor: ProfileActor) {
    if (actor.role !== 'admin') throw new AppError(403, 'ROLE_FORBIDDEN');
  }

  private event(
    type: EventType,
    actor: ProfileActor,
    subjectId: string | null,
    correlationId: string,
  ): WorkflowEvent {
    return {
      id: this.newId(),
      agencyId: actor.agencyId,
      actorId: actor.accountId,
      subjectId,
      type,
      version: 1,
      occurredAt: this.now().toISOString(),
      correlationId,
    };
  }
}
