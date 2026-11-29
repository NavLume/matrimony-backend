import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { checkBiodataFile } from '../src/security/biodata-file-check.js';
import { AppError } from '../src/exception/app-error.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC = 'application/msword';

const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof AppError && error.status === status && error.code === code;

/** A small ZIP-looking file: the local header magic and the entry names, which is all the screen reads. */
const zip = (...names: string[]) =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(names.join('\0'), 'latin1')]);
/** A compound-file-looking file with UTF-16LE stream names. */
const ole = (...names: string[]) =>
  Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.alloc(16),
    ...names.map((n) => Buffer.from(n, 'utf16le')),
  ]);

const photo = (format: 'jpeg' | 'png') =>
  sharp({ create: { width: 40, height: 30, channels: 3, background: '#c0a080' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'secret place' } } })
    [format]()
    .toBuffer();

await test('a PDF passes the PDF screen and is kept as sent', async () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer\n%%EOF\n');
  const out = await checkBiodataFile(pdf, 'application/pdf');
  assert.equal(out.type, 'application/pdf');
  assert.deepEqual(out.bytes, pdf);
  await assert.rejects(
    checkBiodataFile(Buffer.from('%PDF-1.4 /JavaScript (x) %%EOF padding'), 'application/pdf'),
  );
});

await test('a photo is written again without its metadata, and must really be the type it says', async () => {
  for (const format of ['jpeg', 'png'] as const) {
    const bytes = await photo(format);
    assert.ok((await sharp(bytes).metadata()).exif, 'the test photo carries metadata');
    const out = await checkBiodataFile(bytes, `image/${format}`);
    assert.equal(out.type, `image/${format}`);
    const meta = await sharp(out.bytes).metadata();
    assert.equal(meta.format, format);
    assert.equal(meta.exif, undefined);
  }
  // A PNG sent as a JPEG, or text with a photo's type, is refused.
  await assert.rejects(
    checkBiodataFile(await photo('png'), 'image/jpeg'),
    refused(415, 'CV_TYPE_UNSUPPORTED'),
  );
  // The right first bytes but no picture behind them.
  const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(64, 7)]);
  await assert.rejects(checkBiodataFile(broken, 'image/jpeg'), refused(422, 'CV_IMAGE_INVALID'));
});

await test('a Word file must look like one and carry no macros', async () => {
  const fine = zip('[Content_Types].xml', 'word/document.xml', 'word/styles.xml');
  assert.equal((await checkBiodataFile(fine, DOCX)).type, DOCX);
  await assert.rejects(
    checkBiodataFile(zip('word/document.xml', 'word/vbaProject.bin'), DOCX),
    refused(422, 'CV_ACTIVE_CONTENT'),
  );
  await assert.rejects(
    checkBiodataFile(zip('xl/workbook.xml', 'docProps/app.xml'), DOCX),
    refused(415, 'CV_TYPE_UNSUPPORTED'),
  );

  assert.equal((await checkBiodataFile(ole('Root Entry', 'WordDocument'), DOC)).type, DOC);
  await assert.rejects(
    checkBiodataFile(ole('WordDocument', '_VBA_PROJECT'), DOC),
    refused(422, 'CV_ACTIVE_CONTENT'),
  );
  await assert.rejects(
    checkBiodataFile(ole('Workbook', 'SummaryInformation'), DOC),
    refused(415, 'CV_TYPE_UNSUPPORTED'),
  );
  // A ZIP sent as an old .doc is refused by its bytes.
  await assert.rejects(checkBiodataFile(fine, DOC), refused(415, 'CV_TYPE_UNSUPPORTED'));
});

await test('any other type, or a file too short to judge, is refused', async () => {
  for (const type of ['image/gif', 'text/plain', 'application/zip', '']) {
    await assert.rejects(
      checkBiodataFile(Buffer.alloc(64, 1), type),
      refused(415, 'CV_TYPE_UNSUPPORTED'),
    );
  }
  await assert.rejects(
    checkBiodataFile(Buffer.from('%PDF'), 'application/pdf'),
    refused(415, 'CV_TYPE_UNSUPPORTED'),
  );
});
