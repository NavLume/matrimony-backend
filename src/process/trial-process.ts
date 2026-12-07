import { variantKey, type PhotoVariant } from '../bo/photo.js';
import type { MemberTrial, TrialSlot } from '../bo/trial.js';
import { AppError } from '../exception/app-error.js';
import { blurPreview, showcaseBlur, watermark } from '../security/photo-view.js';
import type { ProfileActor } from '../service/profile-service.js';
import type { TrialService } from '../service/trial-service.js';
import type { FileStorage } from '../storage/service/file-storage.js';

/**
 * The trial as the API uses it (WP10). The rules are the service's; this adds the photo of a card from the file
 * storage, after the service has said whether the member may see it clearly.
 */
export class TrialProcess {
  constructor(
    private readonly trials: Pick<
      TrialService,
      'member' | 'photoKey' | 'staff' | 'setPick' | 'open'
    >,
    private readonly storage: FileStorage,
  ) {}

  /** The member's cards; each locked photo becomes a heavily blurred picture made here from the small copy. */
  async member(actor: ProfileActor): Promise<MemberTrial> {
    const { trial, lockedPhotoKeys } = await this.trials.member(actor);
    const photos = await Promise.all(
      lockedPhotoKeys.map(async (key) => {
        const data = key ? await this.storage.get(variantKey(key, 'thumb')) : null;
        if (!data) return null;
        return `data:image/webp;base64,${(await showcaseBlur(data)).toString('base64')}`;
      }),
    );
    return {
      ...trial,
      locked: trial.locked.map((card, index) => ({ ...card, photo: photos[index] ?? null })),
    };
  }

  open(...args: Parameters<TrialService['open']>) {
    return this.trials.open(...args);
  }

  staff(...args: Parameters<TrialService['staff']>) {
    return this.trials.staff(...args);
  }

  setPick(...args: Parameters<TrialService['setPick']>) {
    return this.trials.setPick(...args);
  }

  async photo(actor: ProfileActor, slot: TrialSlot, variant: PhotoVariant): Promise<Buffer> {
    const { storageKey, blurred, viewerCode } = await this.trials.photoKey(actor, slot);
    // Blurred: made from the small copy whatever size was asked, so the clear picture is never sent.
    const data = await this.storage.get(variantKey(storageKey, blurred ? 'thumb' : variant));
    if (!data) throw new AppError(404, 'PHOTO_NOT_FOUND');
    return blurred ? blurPreview(data) : watermark(data, viewerCode);
  }
}
