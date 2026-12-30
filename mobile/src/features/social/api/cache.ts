import { hashKey, onlineManager, type QueryKey } from '@tanstack/react-query';

import { queryClient } from '@/lib/query-client';
import type { FeedItemType, ReactionEmoji, SocialComment, SocialFeedItem } from '@/types/database';
import {
  findFeedItem,
  flattenFeedPages,
  mapFeedPages,
  mergeFeedItemIntoPages,
  feedItemKeys,
  mergeFreshFirstPage,
  SOCIAL_FEED_PAGE_SIZE,
  trimFeedToFirstPage,
  type FeedPages,
} from '../lib/feedList';
import { applyReaction, predictToggledReaction } from '../lib/feedReactions';
import { getFeedItemKey } from '../lib/routes';
import { socialKeys } from './keys';
import { fetchSocialFeed, fetchSocialFeedItem } from './social';

/**
 * Cache helpers shared by the feed, the item page and the comment thread.
 * A feed item can sit in the feed pages and in its item query at once; these
 * keep both (and every viewer key) in step, which replaces the web's per-page
 * `setFeedItems` updates.
 */

type ItemUpdater = (item: SocialFeedItem) => SocialFeedItem | null;

type Viewer = string | null | undefined;
type FeedRead = ReturnType<typeof trackFeedRead>;

// Reads are ordered by dispatch. A successful response protects just the
// posts it covers from older responses. Local writes supersede pending reads.
const pendingReads = new Set<FeedRead>();

function markChanged(viewer: Viewer, key: string, source?: FeedRead) {
  for (const read of pendingReads) {
    if (read === source) break;
    if (read.viewer === viewer && (!read.target || read.target === key)) read.changed.add(key);
  }
}

function trackFeedRead(viewer: Viewer, signal?: AbortSignal, target?: string) {
  function finish() {
    pendingReads.delete(read);
    signal?.removeEventListener('abort', finish);
  }
  const commentCounts = new Map<string, number>();
  const withCommentCount = (item: SocialFeedItem) => {
    const count = commentCounts.get(getFeedItemKey(item));
    return count === undefined ? item : { ...item, comment_count: count };
  };
  const read = { viewer, target, changed: new Set<string>(), commentCounts, withCommentCount, finish };
  pendingReads.add(read);
  signal?.addEventListener('abort', finish);
  return read;
}

const matches = (item: SocialFeedItem, itemType: FeedItemType, itemId: string) =>
  item.id === itemId && item.item_type === itemType;

/** Updates one item in every feed and item query; returning null removes it. */
export function updateFeedItemEverywhere(itemType: FeedItemType, itemId: string, updater: ItemUpdater) {
  queryClient.setQueriesData<FeedPages>({ queryKey: socialKeys.feedRoot }, (data) =>
    data ? mapFeedPages(data, (item) => (matches(item, itemType, itemId) ? updater(item) : item)) : data,
  );
  queryClient.setQueriesData<SocialFeedItem | null>({ queryKey: socialKeys.itemAnyViewer(itemType, itemId) }, (item) =>
    item ? updater(item) : item,
  );
}

export function removeFeedItem(itemType: FeedItemType, itemId: string) {
  const key = getFeedItemKey({ item_type: itemType, id: itemId });
  for (const read of pendingReads) read.changed.add(key);
  void queryClient.cancelQueries({ queryKey: socialKeys.itemAnyViewer(itemType, itemId) });
  updateFeedItemEverywhere(itemType, itemId, () => null);
}

/** Puts a fresh copy of an item into the viewer's feed (prepending it when `allowInsert`) and item query. */
export function mergeFeedItem(userId: string | null | undefined, item: SocialFeedItem, allowInsert: boolean) {
  queryClient.setQueryData<FeedPages>(socialKeys.feed(userId), (data) =>
    data ? mergeFeedItemIntoPages(data, item, allowInsert) : data,
  );
  updateCachedDetail(userId, item);
}

function updateCachedDetail(userId: Viewer, item: SocialFeedItem, next: SocialFeedItem | null = item) {
  const key = socialKeys.item(item.item_type, item.id, userId);
  if (queryClient.getQueryData(key) !== undefined) queryClient.setQueryData(key, next);
}

export async function refreshFeedItem(
  userId: string,
  itemType: FeedItemType,
  itemId: string,
  allowInsert: boolean,
  signal: AbortSignal,
) {
  const key = getFeedItemKey({ item_type: itemType, id: itemId });
  const read = trackFeedRead(userId, signal, key);
  try {
    const item = await fetchSocialFeedItem(itemType, itemId, userId);
    if (signal.aborted || read.changed.has(key)) return false;
    markChanged(userId, key, read);
    if (!item) {
      updateFeedItemEverywhere(itemType, itemId, () => null);
      return false;
    }
    const added = allowInsert && !isFeedItemLoaded(userId, itemType, itemId);
    mergeFeedItem(userId, read.withCommentCount(item), allowInsert);
    return added;
  } finally {
    read.finish();
  }
}

/** The cached copy of an item from the viewer's feed or item query. */
export function getCachedFeedItem(
  userId: string | null | undefined,
  itemType: FeedItemType,
  itemId: string,
): SocialFeedItem | undefined {
  const fromItem = queryClient.getQueryData<SocialFeedItem | null>(socialKeys.item(itemType, itemId, userId));
  if (fromItem) return fromItem;
  const feed = queryClient.getQueryData<FeedPages>(socialKeys.feed(userId));
  return findFeedItem(feed, getFeedItemKey({ item_type: itemType, id: itemId }));
}

export function isFeedItemLoaded(userId: string | null | undefined, itemType: FeedItemType, itemId: string) {
  const feed = queryClient.getQueryData<FeedPages>(socialKeys.feed(userId));
  return findFeedItem(feed, getFeedItemKey({ item_type: itemType, id: itemId })) !== undefined;
}

/**
 * Seeds the item query from the feed so the item page renders at once; its
 * own refresh then runs in the background. Call on press-in.
 */
export function seedSocialItem(item: SocialFeedItem, userId: string | null | undefined) {
  const key = socialKeys.item(item.item_type, item.id, userId);
  if (queryClient.getQueryData(key) !== undefined) return;
  const feedState = queryClient.getQueryState(socialKeys.feed(userId));
  queryClient.setQueryData(key, item, { updatedAt: feedState?.dataUpdatedAt });
}

// ── Feed pages ────────────────────────────────────────────────

/** Drops every page after the first (web caches and refreshes the first 50 items only). */
export function trimFeedCache(userId: string | null | undefined) {
  if (!onlineManager.isOnline()) return;
  queryClient.setQueryData<FeedPages>(socialKeys.feed(userId), (data) => (data ? trimFeedToFirstPage(data) : data));
}

/**
 * Catches up after a realtime gap with one request: the fresh first page is
 * merged into the loaded pages (see `mergeFreshFirstPage`). Resolves with the
 * number of items that were not loaded before.
 */
export async function refreshFeedFirstPage(userId: string | null | undefined, signal?: AbortSignal): Promise<number> {
  const key = socialKeys.feed(userId);
  // A page load in flight would write its pages over the merge when it lands: let it land first.
  const settlePageLoad = async () => {
    const feedQuery = queryClient.getQueryCache().find<FeedPages>({ queryKey: key, exact: true });
    if (feedQuery?.state.fetchStatus === 'fetching') {
      await feedQuery.fetch(undefined, { cancelRefetch: false }).catch(() => undefined);
    }
  };
  if (!onlineManager.isOnline()) return 0;
  // The subscription aborts on disconnect, blur or profile change. Standalone
  // reads still need to notice a disconnect while the request is in flight.
  let disconnected = false;
  const unsubscribe = signal
    ? undefined
    : onlineManager.subscribe((online) => {
        if (!online) disconnected = true;
      });
  const interrupted = () => disconnected || signal?.aborted;
  let read: FeedRead | undefined;
  try {
    await settlePageLoad();
    const atRequest = queryClient.getQueryData<FeedPages>(key);
    if (!atRequest || interrupted()) return 0;
    const loadedAtRequest = feedItemKeys(atRequest);
    read = trackFeedRead(userId, signal);
    const fresh = await fetchSocialFeed(SOCIAL_FEED_PAGE_SIZE, 0, userId);
    if (interrupted()) return 0;
    await settlePageLoad();
    const previous = queryClient.getQueryData<FeedPages>(key);
    if (!previous || interrupted()) return 0;
    return commitFeedHead(read, previous, fresh, loadedAtRequest);
  } finally {
    read?.finish();
    unsubscribe?.();
  }
}

function commitFeedHead(read: FeedRead, previous: FeedPages, fresh: SocialFeedItem[], loadedAtRequest: Set<string>) {
  const userId = read.viewer;
  // Keep a newer copy even when the earlier page omitted that post.
  const prior = flattenFeedPages(previous);
  const before = new Map(prior.map((item) => [getFeedItemKey(item), item]));
  const { changed, withCommentCount } = read;
  for (const id of changed) {
    if (before.has(id)) loadedAtRequest.delete(id);
    else loadedAtRequest.add(id);
  }
  const rows = fresh.map((item) => {
    const id = getFeedItemKey(item);
    return changed.has(id) ? (before.get(id) ?? item) : withCommentCount(item);
  });
  const merged = mergeFreshFirstPage(previous, rows, loadedAtRequest);
  queryClient.setQueryData<FeedPages>(socialKeys.feed(userId), merged);
  const after = feedItemKeys(merged);
  const returned = new Set<string>();
  for (const item of rows) {
    const id = getFeedItemKey(item);
    returned.add(id);
    if (changed.has(id) || !after.has(id)) continue;
    markChanged(userId, id, read);
    updateCachedDetail(userId, item);
  }
  // A row pushed below the page is not a deletion. Only clear a missing
  // detail above a surviving row or when this is the entire feed.
  let covered = fresh.length < SOCIAL_FEED_PAGE_SIZE;
  for (let i = prior.length - 1; i >= 0; i--) {
    const id = getFeedItemKey(prior[i]);
    if (returned.has(id)) covered = true;
    else if (covered && !after.has(id)) {
      markChanged(userId, id, read);
      updateCachedDetail(userId, prior[i], null);
    }
  }
  return [...after].filter((itemKey) => !before.has(itemKey)).length;
}

// ── Reactions ─────────────────────────────────────────────────

type ReactionState = Pick<SocialFeedItem, 'my_reaction' | 'reactions'>;

/** Reconcile only the viewer's copy that still holds this optimistic change. */
function stageReaction<T>(
  key: QueryKey,
  emoji: ReactionEmoji,
  find: (data: T) => ReactionState | undefined,
  move: (data: T, next: ReactionEmoji | null) => T,
) {
  const cache = queryClient.getQueryCache();
  const query = cache.get<T>(hashKey(key));
  if (!query?.state.data) return;
  const original = find(query.state.data);
  if (!original) return;
  const optimistic = predictToggledReaction(original.my_reaction, emoji);
  const saved = queryClient.setQueryData<T>(key, move(query.state.data, optimistic));
  // React Query structurally shares data. Capture the counts it actually
  // stored so a new server count wins, even when my_reaction is unchanged.
  const pending = saved && find(saved);
  return (next = original.my_reaction) => {
    if (!pending || next === optimistic || cache.get(query.queryHash) !== query) return;
    queryClient.setQueryData<T>(key, (current) => {
      if (!current) return;
      const row = find(current);
      if (row?.my_reaction !== optimistic || row.reactions !== pending.reactions) return;
      return move(current, next);
    });
  };
}

export function stageItemReaction(userId: string, itemType: FeedItemType, itemId: string, emoji: ReactionEmoji) {
  const key = getFeedItemKey({ item_type: itemType, id: itemId });
  markChanged(userId, key);
  const feed = stageReaction<FeedPages>(
    socialKeys.feed(userId),
    emoji,
    (data) => findFeedItem(data, key),
    (data, next) => mapFeedPages(data, (item) => (matches(item, itemType, itemId) ? applyReaction(item, next) : item)),
  );
  const detail = stageReaction<SocialFeedItem>(
    socialKeys.item(itemType, itemId, userId),
    emoji,
    (item) => item,
    applyReaction,
  );
  return (next?: ReactionEmoji | null) => {
    feed?.(next);
    detail?.(next);
  };
}

export function stageCommentReaction(userId: string, commentId: string, emoji: ReactionEmoji) {
  const threads = queryClient.getQueriesData<SocialComment[]>({
    queryKey: socialKeys.commentsRoot,
    predicate: (query) => query.queryKey.at(-1) === userId,
  });
  const changes = threads.map(([key]) =>
    stageReaction<SocialComment[]>(
      key,
      emoji,
      (comments) => comments.find((comment) => comment.id === commentId),
      (comments, next) =>
        comments.map((comment) => (comment.id === commentId ? applyReaction(comment, next) : comment)),
    ),
  );
  return (next?: ReactionEmoji | null) => changes.forEach((settle) => settle?.(next));
}

// ── Comments ──────────────────────────────────────────────────

/** A completed thread read supersedes only the count on older post reads. */
export function setCommentCount(itemType: FeedItemType, itemId: string, count: number) {
  const key = getFeedItemKey({ item_type: itemType, id: itemId });
  for (const read of pendingReads) {
    if (!read.target || read.target === key) read.commentCounts.set(key, count);
  }
  updateFeedItemEverywhere(itemType, itemId, (item) =>
    item.comment_count === count ? item : { ...item, comment_count: count },
  );
}

/** True while a screen shows this item's comments (an enabled observer with data). */
export function areCommentsShown(itemType: FeedItemType, itemId: string) {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: socialKeys.commentsAnyViewer(itemType, itemId) })
    .some((query) => query.isActive() && query.state.status === 'success');
}

/** Re-reads comments wherever they are shown (web `reloadComments`). */
export async function reloadComments(itemType: FeedItemType, itemId: string) {
  const queryKey = socialKeys.commentsAnyViewer(itemType, itemId);
  // Refetch normally cancels an older read, except when the first load has
  // no cached data. That load predates the new comment.
  await queryClient.cancelQueries({ queryKey, type: 'active', predicate: (query) => query.state.data === undefined });
  await queryClient.refetchQueries({ queryKey, type: 'active' });
}
