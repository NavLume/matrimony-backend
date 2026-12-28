import type { MatchAnswers, MatchLinkView } from '../bo/match-link.js';
import { variantKey } from '../bo/photo.js';
import { blurPreview } from '../security/photo-view.js';
import type { MatchLinkDraft, MatchLinkService } from '../service/match-link-service.js';
import type { FileStorage } from '../storage/service/file-storage.js';

/** The visitor's side of a match link: the service's rules, plus the pictures, blurred here so no clear one leaves. */
export class MatchLinkProcess {
  constructor(
    private readonly links: Pick<MatchLinkService, 'open' | 'visit' | 'answer'>,
    private readonly storage: FileStorage,
  ) {}

  async open(agencyId: string, token: string): Promise<MatchLinkView> {
    return this.withPictures(await this.links.open(agencyId, token));
  }

  async visit(agencyId: string, token: string, answers: MatchAnswers): Promise<MatchLinkView> {
    return this.withPictures(await this.links.visit(agencyId, token, answers));
  }

  async answer(agencyId: string, token: string, answers: MatchAnswers): Promise<MatchLinkView> {
    return this.withPictures(await this.links.answer(agencyId, token, answers));
  }

  private async withPictures({
    cards,
    otherKeys,
    ...rest
  }: MatchLinkDraft): Promise<MatchLinkView> {
    const [photos, others] = await Promise.all([
      Promise.all(cards.map((card) => this.blurred(card.photoKey))),
      Promise.all(otherKeys.map((key) => this.blurred(key))),
    ]);
    return {
      ...rest,
      cards: cards.map((card, index) => {
        const { photoKey, ...facts } = card;
        return { ...facts, photo: photoKey ? (photos[index] ?? null) : null };
      }),
      others: others.filter((photo) => photo !== null),
    };
  }

  private async blurred(key: string | null): Promise<string | null> {
    const data = key ? await this.storage.get(variantKey(key, 'thumb')) : null;
    if (!data) return null;
    return `data:image/webp;base64,${(await blurPreview(data)).toString('base64')}`;
  }
}
