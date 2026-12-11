import { useMediaQuery } from './use-media-query';

/** Phone width in a browser. The Mac app never gets the phone layout, however
 *  narrow its window, so a page that shows phone-only sub views asks here. */
export const PHONE_QUERY = '(max-width: 720px)';

export function useIsPhone(): boolean {
  const narrow = useMediaQuery(PHONE_QUERY);
  return narrow && !(typeof window !== 'undefined' && window.agentuseDesktop);
}
