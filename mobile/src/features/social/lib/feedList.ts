import { replaceEqualDeep, type InfiniteData } from '@tanstack/react-query';

import type { SocialFeedItem } from '@/types/database';
import { getFeedItemKey } from './routes';

/** Page size of `get_social_feed` (web `SOCIAL_FEED_PAGE_SIZE`; the RPC default is 30). */
export const SOCIAL_FEED_PAGE_SIZE = 50;

// Plain RPC responses and older persisted pages are arrays. A modified page
// keeps its original paging decision even when items are added or removed.
export type FeedPage =
  | SocialFeedItem[]
  | {
      items: SocialFeedItem[];
      hasMore: boolean;
      /** Rows read at a new offset but already present in the feed. */
      skipped?: number;
      /** Deletions confirmed by a boundary check, consumed when appending. */
      removed?: string[];
    };
export type FeedPages = InfiniteData<FeedPage, number>;

export function pageItems(page: FeedPage) {
  return Array.isArray(page) ? page : page.items;
}

function pageHasMore(page: FeedPage) {
  return Array.isArray(page) ? page.length >= SOCIAL_FEED_PAGE_SIZE : page.hasMore;
}

function withPageItems(page: FeedPage, items: SocialFeedItem[]): FeedPage {
  if (!Array.isArray(page)) return { ...page, items };
  const hasMore = pageHasMore(page);
  // Keep the array format unless the edit crossed the page-size threshold.
  return hasMore === pageHasMore(items) ? items : { items, hasMore };
}

function loadedItemKeys(pages: FeedPage[]) {
  return pages.flatMap((page) => pageItems(page).map(getFeedItemKey));
}

export type FeedFilter = 'all' | 'coupon' | 'post' | 'casino';

export const FEED_FILTERS: { value: FeedFilter; label: string }[] = [
  { value: 'all', label: 'Wszystko' },
  { value: 'coupon', label: 'Kupony' },
  { value: 'post', label: 'Posty' },
  { value: 'casino', label: 'Kasyno' },
];

export const FILTER_EMPTY_TITLES: Record<Exclude<FeedFilter, 'all'>, string> = {
  coupon: 'Brak kuponów w tej chwili',
  post: 'Brak postów w tej chwili',
  casino: 'Brak aktywności kasyna w tej chwili',
};

export function parseFeedFilter(value: string | string[] | null | undefined): FeedFilter {
  return value === 'coupon' || value === 'post' || value === 'casino' ? value : 'all';
}

export function filterFeedItems(items: SocialFeedItem[], filter: FeedFilter): SocialFeedItem[] {
  if (filter === 'all') return items;
  return items.filter((item) => item.item_type === filter);
}

/** All loaded pages as one list. Offset paging can repeat an item across pages; the first copy wins. */
export function flattenFeedPages(data: FeedPages): SocialFeedItem[] {
  if (data.pages.length === 1) return pageItems(data.pages[0]);
  const seen = new Set<string>();
  const items: SocialFeedItem[] = [];
  for (const page of data.pages) {
    for (const item of pageItems(page)) {
      const key = getFeedItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  return items;
}

/**
 * Offset of the next page: every distinct item loaded so far, including items
 * that realtime prepended (they pushed older rows down on the server too). A
 * page read after such rows were added repeats the rows they pushed down;
 * those count once. A completely repeated page advances the offset once
 * until the missing head is recovered.
 */
export function getNextFeedOffset(lastPage: FeedPage, allPages: FeedPage[]): number | undefined {
  if (!pageHasMore(lastPage)) return undefined;
  const skipped = allPages.reduce((n, page) => n + (Array.isArray(page) ? 0 : (page.skipped ?? 0)), 0);
  return new Set(loadedItemKeys(allPages)).size + skipped;
}

function isFeedPages(data: unknown): data is FeedPages {
  return typeof data === 'object' && data !== null && 'pages' in data && 'pageParams' in data;
}

/**
 * InfiniteQuery appends to the snapshot from fetch start. Commit just the new
 * page onto the current cache so realtime edits made during the read survive.
 * The same callback runs for select results and ordinary cache writes.
 */
export function shareFeedData(current: unknown, incoming: unknown) {
  if (!isFeedPages(current) || !isFeedPages(incoming) || incoming.pages.length !== current.pages.length + 1) {
    return replaceEqualDeep(current, incoming);
  }
  const known = feedItemKeys(current);
  const snapshot = incoming.pages.slice(0, -1);
  if (snapshot.some((page, index) => page !== current.pages[index])) {
    for (const key of loadedItemKeys(snapshot)) known.add(key);
  }
  const page = incoming.pages[incoming.pages.length - 1];
  const items = pageItems(page).filter((item) => {
    const key = getFeedItemKey(item);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  const removed = new Set(Array.isArray(page) ? [] : page.removed);
  const base = removed.size
    ? mapFeedPages(current, (item) => (removed.has(getFeedItemKey(item)) ? null : item))
    : current;
  const previous = current.pages[current.pages.length - 1];
  // A full page can repeat after a gap. Advance past it once, without
  // caching 50 duplicates. Stop if the next offset also makes no progress.
  const append: FeedPage =
    items.length === 0 && pageHasMore(page)
      ? { items, skipped: SOCIAL_FEED_PAGE_SIZE, hasMore: Array.isArray(previous) || !previous?.skipped }
      : { items, hasMore: pageHasMore(page) };
  return { pages: [...base.pages, append], pageParams: incoming.pageParams };
}

/** Maps every loaded item; returning null removes it. Pages that do not change keep their identity. */
export function mapFeedPages(data: FeedPages, map: (item: SocialFeedItem) => SocialFeedItem | null): FeedPages {
  let changed = false;
  const pages = data.pages.map((page) => {
    let pageChanged = false;
    const next: SocialFeedItem[] = [];
    for (const item of pageItems(page)) {
      const mapped = map(item);
      if (mapped !== item) pageChanged = true;
      if (mapped) next.push(mapped);
    }
    if (!pageChanged) return page;
    changed = true;
    return withPageItems(page, next);
  });
  return changed ? { ...data, pages } : data;
}

/** Replaces a loaded item in place, or prepends it when `allowInsert` (web `mergeFeedItem`). */
export function mergeFeedItemIntoPages(data: FeedPages, nextItem: SocialFeedItem, allowInsert: boolean): FeedPages {
  const key = getFeedItemKey(nextItem);
  if (findFeedItem(data, key)) {
    return mapFeedPages(data, (item) => (getFeedItemKey(item) === key ? nextItem : item));
  }
  if (!allowInsert) return data;
  const [first = [], ...rest] = data.pages;
  const updated = withPageItems(first, [nextItem, ...pageItems(first)]);
  return { ...data, pages: [updated, ...rest] };
}

export function feedItemKeys(data: FeedPages): Set<string> {
  return new Set(loadedItemKeys(data.pages));
}

/**
 * Merges a freshly read first page into the loaded pages after a realtime gap,
 * so catching up is one request however far the user scrolled. With only the
 * first page loaded, the fresh page replaces it (keeping items that arrived
 * during the request on top). Otherwise loaded items take their fresh copy
 * and new ones go in front of the loaded item that
 * follows them in the fresh page. New items past the last loaded one are left
 * to the next page load, which reaches them by offset (unless the fresh page
 * is the whole feed). Items that were loaded when the request started and are
 * missing from the fresh page were removed if they sat above the last item it
 * still holds (anywhere, when the fresh page is the whole feed); items that
 * arrived during the request stay. Without any overlap (more new items than a
 * page) the fresh page replaces everything, since the items between would be
 * missing.
 */
export function mergeFreshFirstPage(
  data: FeedPages,
  response: SocialFeedItem[],
  loadedAtRequest: ReadonlySet<string>,
): FeedPages {
  const loadedKeys = loadedItemKeys(data.pages);
  const loaded = new Set(loadedKeys);
  // An item removed while the request was in flight must stay removed.
  const fresh = response.filter((item) => {
    const key = getFeedItemKey(item);
    return !loadedAtRequest.has(key) || loaded.has(key);
  });
  const freshByKey = new Map(fresh.map((item) => [getFeedItemKey(item), item]));
  const complete = !pageHasMore(response);
  if (!complete && (data.pages.length === 1 || fresh.every((item) => !loaded.has(getFeedItemKey(item))))) {
    const arrived = pageItems(data.pages[0] ?? []).filter((item) => {
      const key = getFeedItemKey(item);
      return !loadedAtRequest.has(key) && !freshByKey.has(key);
    });
    const head = withPageItems(response, [...arrived, ...fresh]);
    // A repeat at offset 50 already confirmed the old head as the second page.
    const second = data.pages[1];
    if (!Array.isArray(second) && second?.skipped && data.pageParams[1] === SOCIAL_FEED_PAGE_SIZE) {
      return { ...data, pages: [head, data.pages[0], ...data.pages.slice(2)] };
    }
    return { pages: [head], pageParams: data.pageParams.slice(0, 1) };
  }
  const insertBefore = new Map<string, SocialFeedItem[]>();
  let pending: SocialFeedItem[] = [];
  for (const item of fresh) {
    const key = getFeedItemKey(item);
    if (!loaded.has(key)) pending.push(item);
    else if (pending.length > 0) {
      insertBefore.set(key, pending);
      pending = [];
    }
  }
  const tail = complete ? pending : [];
  let lastCovered = loadedKeys.length;
  if (!complete) {
    lastCovered -= 1;
    while (lastCovered >= 0 && !freshByKey.has(loadedKeys[lastCovered])) lastCovered -= 1;
  }
  let position = -1;
  let changed = false;
  const pages = data.pages.map((page, pageIndex) => {
    const isLast = pageIndex === data.pages.length - 1;
    let pageChanged = (isLast && tail.length > 0) || (complete && pageHasMore(page));
    const next: SocialFeedItem[] = [];
    for (const item of pageItems(page)) {
      position += 1;
      const key = getFeedItemKey(item);
      const before = insertBefore.get(key);
      if (before) {
        next.push(...before);
        pageChanged = true;
      }
      const kept = freshByKey.get(key) ?? (position < lastCovered && loadedAtRequest.has(key) ? null : item);
      if (kept !== item) pageChanged = true;
      if (kept) next.push(kept);
    }
    if (isLast) next.push(...tail);
    if (!pageChanged) return page;
    changed = true;
    return withPageItems(complete ? fresh : page, next);
  });
  return changed ? { ...data, pages } : data;
}

/** Keeps only the first page (the web caches and refreshes just the first 50 items). */
export function trimFeedToFirstPage(data: FeedPages): FeedPages {
  if (data.pages.length <= 1) return data;
  return { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) };
}

export function findFeedItem(data: FeedPages | undefined, key: string): SocialFeedItem | undefined {
  if (!data) return undefined;
  for (const page of data.pages) {
    const found = pageItems(page).find((item) => getFeedItemKey(item) === key);
    if (found) return found;
  }
  return undefined;
}

export function isAkoItem(item: SocialFeedItem): boolean {
  return item.item_type === 'coupon' && item.legs !== null && item.legs.length > 1;
}

export interface SocialStoryProfile {
  userId: string;
  username: string;
  avatarUrl: string | null;
}

/** Up to eight distinct authors, in feed order, for the stories strip fallback tiles. */
export function getStoryProfiles(items: SocialFeedItem[]): SocialStoryProfile[] {
  const seen = new Set<string>();
  const profiles: SocialStoryProfile[] = [];
  for (const item of items) {
    if (seen.has(item.user_id)) continue;
    seen.add(item.user_id);
    profiles.push({ userId: item.user_id, username: item.username, avatarUrl: item.avatar_url ?? null });
    if (profiles.length >= 8) break;
  }
  return profiles;
}
