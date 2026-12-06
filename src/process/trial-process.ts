import { variantKey, type PhotoVariant } from '../bo/photo.js';
import type { TrialSlot } from '../bo/trial.js';
import { AppError } from '../exception/app-error.js';
import { blurPreview, watermark } from '../security/photo-view.js';
import type { ProfileActor } from '../service/profile-service.js';
import type { TrialService } from '../service/trial-service.js';
import type { FileStorage } from '../storage/service/file-storage.js';

/**
 * The trial as the API uses it (WP10). The rules are the service's; this adds the photo of a card from the file
 * storage, after the service has said whether the member may see it clearly.
 */
export class TrialProcess {
  constructor(
    private readonly trials: Pick<TrialService, 'member' | 'photoKey' | 'staff' | 'setPick'>,
    private readonly storage: FileStorage,
  ) {}

  member(...args: Parameters<TrialService['member']>) {
    return this.trials.member(...args);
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
