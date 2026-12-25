import { inflateSync } from 'node:zlib';
import { AppError } from '../exception/app-error.js';

/**
 * A screen for an uploaded PDF, not a guarantee. It refuses what is plainly not a PDF and what
 * carries active content that a biodata never needs: scripts, launch actions, forms that submit,
 * links that open other files, rich media and attached files. Names inside a PDF may be written with
 * #xx escapes, which are decoded before looking, so `/J#61vaScript` does not slip through.
 *
 * Only the document's structure is read. The body of a stream (a picture, a font, the text of a page)
 * is left out: a few megabytes of picture data contain `/JS` or `/AA` by pure chance, and ordinary
 * files were refused for it (25 December 2026). The one kind of stream that holds structure, an object
 * stream, is unpacked and read too. An `/OpenAction` or `/AA` is fine in itself, since most programs
 * write one to say which page to open at: what matters is whether an action runs something.
 *
 * That is also why the file is only ever served with `nosniff`, a sandboxing content-security-policy
 * and no caching, and only to someone allowed to see it.
 */
const GAP = String.raw`(?:\s|%[^\r\n]*[\r\n])*`;
const REFERENCE = String.raw`\d+\s+\d+\s+R\b`;
const ACTIVE_CONTENT = new RegExp(
  [
    // The kind of an action: /S /JavaScript
    String.raw`/S${GAP}/(?:JavaScript|Launch|SubmitForm|ImportData|GoToR|GoToE)\b`,
    // The script itself, the document's list of scripts, or what to launch
    String.raw`/(?:JavaScript|JS|Launch)${GAP}(?:\(|<|\[|${REFERENCE})`,
    // An attached file, as the entry that points to it or as its own type
    String.raw`/EF${GAP}(?:<<|${REFERENCE})`,
    String.raw`/EmbeddedFile${GAP}(?:<<|${REFERENCE})`,
    String.raw`/Type${GAP}/EmbeddedFile\b`,
    String.raw`/Subtype${GAP}/RichMedia\b`,
  ].join('|'),
);

/** The most text unpacked from object streams in one file, so a small file cannot unpack into a huge one. */
const UNPACK_LIMIT = 24 * 1024 * 1024;

function unpack(body: Buffer, limit: number): Buffer | null {
  try {
    return inflateSync(body, { maxOutputLength: limit });
  } catch {
    return null;
  }
}

/** The document's structure: everything outside the streams, and the object streams unpacked. */
function structureOf(bytes: Buffer): string {
  const text = bytes.toString('latin1');
  const start = />>\s*stream\r?\n/g;
  const parts: string[] = [];
  let from = 0;
  let left = UNPACK_LIMIT;
  for (;;) {
    start.lastIndex = from;
    const opening = start.exec(text);
    if (!opening) break;
    const bodyAt = opening.index + opening[0].length;
    const end = text.indexOf('endstream', bodyAt);
    // No end: nothing says it is a stream, so all of it is read.
    if (end < 0) break;
    const before = text.slice(from, opening.index + 2);
    parts.push(before);
    const dictionary = decodeNames(before.slice(before.lastIndexOf('obj') + 3));
    if (/\/ObjStm\b/.test(dictionary) && left > 0) {
      const inside = unpack(bytes.subarray(bodyAt, end), left);
      if (inside) {
        left -= inside.length;
        parts.push(inside.toString('latin1'));
      }
    }
    from = end;
  }
  parts.push(text.slice(from));
  return decodeNames(parts.join('\n'));
}

const decodeNames = (text: string) =>
  text.replace(/#([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

export function assertPdf(bytes: Buffer): void {
  if (bytes.length < 16 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new AppError(415, 'CV_NOT_A_PDF');
  }
  // A PDF ends with %%EOF, allowing for trailing whitespace or a short tail.
  if (
    !bytes
      .subarray(Math.max(0, bytes.length - 2048))
      .toString('latin1')
      .includes('%%EOF')
  ) {
    throw new AppError(415, 'CV_NOT_A_PDF');
  }
  if (ACTIVE_CONTENT.test(structureOf(bytes))) throw new AppError(422, 'CV_ACTIVE_CONTENT');
}
