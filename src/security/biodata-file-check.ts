import sharp from 'sharp';
import { CV_TYPES, MAX_CV_BYTES, type CvType } from '../bo/cv.js';
import { AppError } from '../exception/app-error.js';
import { inImageQueue } from './image-queue.js';
import { assertPdf } from './pdf-check.js';

/**
 * Checks an uploaded biodata file by its bytes, not by its name or the type the browser declared (which must still
 * agree with what the bytes are), and returns the bytes to store.
 *
 * - PDF: the active-content screen of `assertPdf`.
 * - JPEG and PNG: decoded and written again, upright, without metadata. A phone photo's location never reaches
 *   storage, and anything that does not decode as a picture is refused.
 * - .docx: a ZIP that holds `word/document.xml` and no macros (`vbaProject.bin`, macro-enabled content types).
 * - .doc: a Word compound file (`WordDocument` stream) without a macro storage (`Macros`, `_VBA_PROJECT`).
 *
 * Word files are only ever sent as downloads with `nosniff` and a sandboxing policy (see the controller); this
 * screen keeps out the plainly dangerous ones, it is not an anti-virus.
 */
export async function checkBiodataFile(
  bytes: Buffer,
  declared: string,
): Promise<{ bytes: Buffer; type: CvType }> {
  const type = CV_TYPES.find((candidate) => declared.toLowerCase().startsWith(candidate));
  if (!type || bytes.length < 16) throw new AppError(415, 'CV_TYPE_UNSUPPORTED');
  const starts = (...head: number[]) => head.every((byte, i) => bytes[i] === byte);

  switch (type) {
    case 'application/pdf':
      assertPdf(bytes);
      return { bytes, type };
    case 'image/jpeg':
    case 'image/png': {
      const isJpeg = starts(0xff, 0xd8, 0xff);
      const isPng = starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
      if ((type === 'image/jpeg' && !isJpeg) || (type === 'image/png' && !isPng)) {
        throw new AppError(415, 'CV_TYPE_UNSUPPORTED');
      }
      let clean: Buffer;
      try {
        clean = await inImageQueue(() => reencode(bytes, type));
        // Writing a picture again can make it bigger than it came (a palette PNG, a lightly compressed JPEG).
        // A page of text stays readable at this size, and the stored file must stay under the limit.
        if (clean.length > MAX_CV_BYTES)
          clean = await inImageQueue(() => reencode(bytes, type, FALLBACK_SIDE));
      } catch (error) {
        // The queue was too long: the picture itself was never looked at.
        if (error instanceof AppError) throw error;
        throw new AppError(422, 'CV_IMAGE_INVALID');
      }
      if (clean.length > MAX_CV_BYTES) throw new AppError(413, 'CV_TOO_LARGE');
      return { bytes: clean, type };
    }
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
      // Entry names in a ZIP are stored as plain text in each local header.
      const text = bytes.toString('latin1');
      if (!starts(0x50, 0x4b, 0x03, 0x04) || !text.includes('word/document.xml')) {
        throw new AppError(415, 'CV_TYPE_UNSUPPORTED');
      }
      if (/vbaProject\.bin|macroEnabled|vbaData\.xml/i.test(text)) {
        throw new AppError(422, 'CV_ACTIVE_CONTENT');
      }
      return { bytes, type };
    }
    case 'application/msword': {
      if (!starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
        throw new AppError(415, 'CV_TYPE_UNSUPPORTED');
      }
      // Stream and storage names in a compound file are UTF-16LE.
      const has = (name: string) => bytes.includes(Buffer.from(name, 'utf16le'));
      if (!has('WordDocument')) throw new AppError(415, 'CV_TYPE_UNSUPPORTED');
      if (has('Macros') || has('_VBA_PROJECT')) throw new AppError(422, 'CV_ACTIVE_CONTENT');
      return { bytes, type };
    }
  }
}

/** The longest side a picture is shrunk to when writing it again at full size went over the limit. */
const FALLBACK_SIDE = 2400;

function reencode(
  bytes: Buffer,
  type: 'image/jpeg' | 'image/png',
  maxSide?: number,
): Promise<Buffer> {
  let image = sharp(bytes, { limitInputPixels: 60_000_000 }).rotate();
  if (maxSide) image = image.resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true });
  return type === 'image/jpeg'
    ? image.jpeg({ quality: maxSide ? 80 : 88 }).toBuffer()
    : image.png({ compressionLevel: 9, palette: Boolean(maxSide) }).toBuffer();
}
