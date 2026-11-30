/**
 * Where a person may be sent after signing in, or null. The value comes from the browser, so only a
 * path inside this site is allowed: it starts with one "/" (never "//" or "/\"), holds no backslash,
 * whitespace or control character (browsers treat some of them as "/" or drop them), stays that way
 * once decoded (an encoded "//" or "\" must not become one later), and does not lead back to a
 * sign-in or registration page. The language prefix is not part of it; the redirect adds it.
 *
 * The website has the same rule (`frontend/src/features/auth/return-to.ts`); keep them in step.
 */
export const RETURN_PATH_MAX_LENGTH = 512;

export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > RETURN_PATH_MAX_LENGTH)
    return null;
  if (!isPlainPath(value)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!isPlainPath(decoded)) return null;
  const path = value.split(/[?#]/)[0] ?? '';
  if (path === '/' || /^\/(login|phone|register|signup)/.test(path)) return null;
  // A language prefix would be doubled by the redirect, which adds the person's own.
  if (/^\/(bn|en)(\/|$)/.test(path)) return null;
  return value;
}

function isPlainPath(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  // A scheme can only come before the first "/", which is the very first character here.
  if (/[\\\s]/.test(value)) return false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}
