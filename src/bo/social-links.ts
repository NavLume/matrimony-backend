/**
 * The agency's own pages on social networks, shown as icons in the site's footer and edited by its admin
 * (owner, 23 December 2026). A link must open a page of that network: a bare front page (facebook.com) or another
 * site's address is refused, so an icon never leads somewhere it does not say.
 */
export const SOCIAL_HOSTS = {
  facebook: ['facebook.com', 'fb.com', 'fb.me'],
  instagram: ['instagram.com'],
  youtube: ['youtube.com', 'youtu.be'],
} as const;
export type SocialNetwork = keyof typeof SOCIAL_HOSTS;

export const MAX_SOCIAL_URL = 300;

export function isSocialUrl(network: SocialNetwork, value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      SOCIAL_HOSTS[network].some(
        (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
      ) &&
      url.pathname.replaceAll('/', '') !== ''
    );
  } catch {
    return false;
  }
}
