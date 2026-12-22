import type {
  FaqIcon,
  FaqItem,
  FaqItemInput,
  FaqTopic,
  FaqTopicInput,
  Localized,
} from '../../../bo/faq.js';
import type { Transaction } from '../../config/database.js';

type Row = Record<string, unknown>;

const text = (value: unknown): Localized => {
  const raw = (value ?? {}) as Partial<Localized>;
  return { bn: raw.bn ?? '', en: raw.en ?? '' };
};

const json = (value: unknown) => JSON.stringify(value);

/** The agency's FAQ topics and questions (migration 107). Removed rows are kept and never read. */
export class FaqRepository {
  /** Every topic not removed, in order, each with its questions not removed, in order. Two queries, no N+1. */
  async topics(tx: Transaction, agencyId: string): Promise<FaqTopic[]> {
    const topics = await tx.query(
      `SELECT id, icon, title FROM matrimony.faq_topics
        WHERE agency_id = $1 AND removed_at IS NULL ORDER BY position, created_at, id`,
      [agencyId],
    );
    const items = await tx.query(
      `SELECT i.id, i.topic_id, i.question, i.answer, i.visible
         FROM matrimony.faq_items i
         JOIN matrimony.faq_topics t ON t.agency_id = i.agency_id AND t.id = i.topic_id
        WHERE i.agency_id = $1 AND i.removed_at IS NULL AND t.removed_at IS NULL
        ORDER BY i.position, i.created_at, i.id`,
      [agencyId],
    );
    const byTopic = new Map<string, FaqItem[]>();
    for (const row of items.rows as Row[]) {
      const list = byTopic.get(row.topic_id as string) ?? [];
      list.push({
        id: row.id as string,
        question: text(row.question),
        answer: text(row.answer),
        visible: row.visible as boolean,
      });
      byTopic.set(row.topic_id as string, list);
    }
    return (topics.rows as Row[]).map((row) => ({
      id: row.id as string,
      icon: row.icon as FaqIcon,
      title: text(row.title),
      items: byTopic.get(row.id as string) ?? [],
    }));
  }

  async insertTopic(
    tx: Transaction,
    agencyId: string,
    input: FaqTopicInput,
    position: number,
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.faq_topics (agency_id, position, icon, title)
       VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [agencyId, position, input.icon, json(input.title)],
    );
    return (result.rows[0] as Row).id as string;
  }

  /** False when the topic does not exist or was removed. */
  async updateTopic(
    tx: Transaction,
    agencyId: string,
    id: string,
    input: FaqTopicInput,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.faq_topics SET icon = $3, title = $4::jsonb, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id, input.icon, json(input.title)],
    );
    return result.rowCount === 1;
  }

  async removeTopic(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.faq_topics SET removed_at = now(), updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id],
    );
    return result.rowCount === 1;
  }

  async setTopicPosition(tx: Transaction, agencyId: string, id: string, position: number) {
    await tx.query(
      `UPDATE matrimony.faq_topics SET position = $3, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id, position],
    );
  }

  /** The topic's row lock, so two saves into one topic cannot pick the same place. */
  async lockTopic(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(
      `SELECT id FROM matrimony.faq_topics
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL FOR UPDATE`,
      [agencyId, id],
    );
    return result.rowCount === 1;
  }

  /** The topic a question is in, or null when the question does not exist or was removed. */
  async itemTopic(tx: Transaction, agencyId: string, id: string): Promise<string | null> {
    const result = await tx.query(
      `SELECT topic_id FROM matrimony.faq_items WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id],
    );
    return ((result.rows[0] as Row | undefined)?.topic_id as string | undefined) ?? null;
  }

  async lastItemPosition(tx: Transaction, agencyId: string, topicId: string): Promise<number> {
    const result = await tx.query(
      `SELECT coalesce(max(position), 0) AS last FROM matrimony.faq_items
        WHERE agency_id = $1 AND topic_id = $2 AND removed_at IS NULL`,
      [agencyId, topicId],
    );
    return Number((result.rows[0] as Row).last);
  }

  async insertItem(
    tx: Transaction,
    agencyId: string,
    input: FaqItemInput,
    position: number,
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.faq_items (agency_id, topic_id, position, question, answer, visible)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6) RETURNING id`,
      [agencyId, input.topicId, position, json(input.question), json(input.answer), input.visible],
    );
    return (result.rows[0] as Row).id as string;
  }

  /** `position` moves it (to the end of another topic); null keeps its place. */
  async updateItem(
    tx: Transaction,
    agencyId: string,
    id: string,
    input: FaqItemInput,
    position: number | null,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.faq_items
          SET topic_id = $3, question = $4::jsonb, answer = $5::jsonb, visible = $6,
              position = coalesce($7, position), updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [
        agencyId,
        id,
        input.topicId,
        json(input.question),
        json(input.answer),
        input.visible,
        position,
      ],
    );
    return result.rowCount === 1;
  }

  async removeItem(tx: Transaction, agencyId: string, id: string): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.faq_items SET removed_at = now(), updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id],
    );
    return result.rowCount === 1;
  }

  async setItemPosition(tx: Transaction, agencyId: string, id: string, position: number) {
    await tx.query(
      `UPDATE matrimony.faq_items SET position = $3, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, id, position],
    );
  }
}
