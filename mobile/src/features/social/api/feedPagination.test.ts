import { InfiniteQueryObserver, onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { filterFeedItems, pageItems, type FeedPages } from '../lib/feedList';
import { makeCouponFeedItem, makePostFeedItem, makePostPage } from '../lib/testFactories';
import { mergeFeedItem, refreshFeedFirstPage, removeFeedItem, trimFeedCache } from './cache';
import { socialFeedQuery, socialKeys } from './queries';
import { fetchSocialFeed } from './social';

vi.mock('@/lib/query-client', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const queryClient = new QueryClient({ defaultOptions: { queries: { networkMode: 'offlineFirst', retry: false } } });
  return { queryClient, PAGE_DATA_QUERY_OPTIONS: { refetchOnMount: 'always' } };
});

vi.mock('./social', () => ({ fetchSocialFeed: vi.fn() }));

const feedKey = socialKeys.feed('viewer');
const offsets = () => vi.mocked(fetchSocialFeed).mock.calls.map(([, offset]) => offset);

function serveFeed(items: ReturnType<typeof makePostPage>) {
  vi.mocked(fetchSocialFeed).mockImplementation(async (limit, offset) => items.slice(offset, offset + limit));
}

function restoreThreePages() {
  queryClient.setQueryData<FeedPages>(
    feedKey,
    {
      pages: [makePostPage(50), makePostPage(50, 50), makePostPage(50, 100)],
      pageParams: [0, 50, 100],
    },
    { updatedAt: 1 },
  );
}

async function openFeed() {
  const feed = new InfiniteQueryObserver(queryClient, socialFeedQuery('viewer'));
  onTestFinished(feed.subscribe(() => {}));
  await feed.refetch();
  return feed;
}

async function finishPaging(feed: Awaited<ReturnType<typeof openFeed>>) {
  for (let i = 0; i < 10 && feed.getCurrentResult().hasNextPage; i++) await feed.fetchNextPage();
  const { data, hasNextPage } = feed.getCurrentResult();
  expect(hasNextPage).toBe(false);
  return data?.map((row) => row.id) ?? [];
}

describe('Social pagination after realtime updates', () => {
  afterEach(() => {
    queryClient.clear();
    onlineManager.setOnline(true);
    vi.resetAllMocks();
  });

  it.each([50, 51])('advances past a repeated page before subscribing with %i original posts', async (count) => {
    const server = makePostPage(count, 50);
    serveFeed(server);
    const feed = await openFeed();
    server.unshift(...makePostPage(50));

    for (let attempt = 0; attempt < 4; attempt++) {
      const { hasNextPage, data } = feed.getCurrentResult();
      if (!hasNextPage || filterFeedItems(data ?? [], 'coupon').length) break;
      await feed.fetchNextPage();
    }

    const cached = queryClient.getQueryData<FeedPages>(feedKey)!;
    expect(offsets()).toEqual([0, 50, 100]);
    expect(cached.pages.flatMap(pageItems)).toHaveLength(count);
    expect(feed.getCurrentResult().hasNextPage).toBe(false);

    expect(await refreshFeedFirstPage('viewer')).toBe(50);
    expect(feed.getCurrentResult().data?.map((row) => row.id)).toEqual(server.map((row) => row.id));
    expect(feed.getCurrentResult().hasNextPage).toBe(false);
  });

  it('stops if even the next offset yields only known rows', async () => {
    vi.mocked(fetchSocialFeed).mockResolvedValue(makePostPage(50));
    const feed = await openFeed();
    for (let i = 0; i < 5 && feed.getCurrentResult().hasNextPage; i++) await feed.fetchNextPage();
    expect(offsets()).toEqual([0, 50, 100]);
    expect(feed.getCurrentResult().hasNextPage).toBe(false);
    expect(queryClient.getQueryData<FeedPages>(feedKey)?.pages.flatMap(pageItems)).toHaveLength(50);
  });

  it('keeps a realtime insert and removal when an older page finishes late', async () => {
    const server = makePostPage(53);
    serveFeed(server);
    const feed = await openFeed();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(fetchSocialFeed).mockImplementationOnce(async () => {
      await delayed;
      return makePostPage(3, 50);
    });
    const page = feed.fetchNextPage();
    mergeFeedItem('viewer', makePostFeedItem({ id: 'live' }), true);
    removeFeedItem('post', 'post-5');
    release();
    await page;

    const ids = feed.getCurrentResult().data?.map((item) => item.id);
    expect({ first: ids?.[0], removedVisible: ids?.includes('post-5') }).toEqual({
      first: 'live',
      removedVisible: false,
    });
    expect(ids?.at(-1)).toBe('post-52');
    expect(ids).toHaveLength(53);
    expect(offsets()).toEqual([0, 50]);
  });

  it('keeps the boundary post when a deletion lands before the second page is selected', async () => {
    const server = makePostPage(52, 1);
    serveFeed(server);
    const feed = await openFeed();
    vi.mocked(fetchSocialFeed).mockImplementationOnce(async (limit, offset) => {
      server.splice(29, 1);
      removeFeedItem('post', 'post-30');
      return server.slice(offset, offset + limit);
    });

    await feed.fetchNextPage();
    const tail = feed.getCurrentResult().data?.slice(-2);
    expect(tail?.map((item) => item.id)).toEqual(['post-51', 'post-52']);
    await refreshFeedFirstPage('viewer');
    const { data, hasNextPage } = feed.getCurrentResult();
    expect(data?.map((item) => item.id)).toEqual(server.map((item) => item.id));
    expect(hasNextPage).toBe(false);
    expect(offsets()).toEqual([0, 50, 49, 0]);
  });

  it('does not undo a realtime removal when a first-page refresh finishes late', async () => {
    serveFeed(makePostPage(50));
    const feed = await openFeed();
    vi.mocked(fetchSocialFeed).mockImplementationOnce(async () => {
      removeFeedItem('post', 'post-5');
      mergeFeedItem('viewer', makePostFeedItem({ id: 'live' }), true);
      return makePostPage(50);
    });

    expect(await refreshFeedFirstPage('viewer')).toBe(0);
    const ids = feed.getCurrentResult().data?.map((row) => row.id);
    expect(ids?.[0]).toBe('live');
    expect(ids).not.toContain('post-5');
    expect(ids).toHaveLength(50);
    expect(feed.getCurrentResult().hasNextPage).toBe(true);
  });

  it.each([true, false])('recovers a missed deletion on page two (head refreshed: %s)', async (refresh) => {
    const server = makePostPage(101, 1);
    serveFeed(server);
    const feed = await openFeed();
    await feed.fetchNextPage();
    server.splice(69, 1);
    if (refresh) await refreshFeedFirstPage('viewer');
    await feed.fetchNextPage();

    const ids = feed.getCurrentResult().data?.map((item) => item.id);
    expect({ last: ids?.at(-1), removedVisible: ids?.includes('post-70') }).toEqual({
      last: 'post-101',
      removedVisible: false,
    });
    expect(ids).toHaveLength(100);
    expect(offsets()).toEqual(refresh ? [0, 50, 0, 99, 49] : [0, 50, 99, 49]);
  });

  it.each([
    [30, 8],
    [51, 9],
    [70, 9],
    [100, 9],
  ])('finishes a 300-post feed after missing DELETE #%i in %i reads', async (deleted, reads) => {
    const server = makePostPage(300, 1);
    serveFeed(server);
    const feed = await openFeed();
    await feed.fetchNextPage();
    server.splice(deleted - 1, 1);
    await refreshFeedFirstPage('viewer');

    const ids = await finishPaging(feed);
    expect({ count: ids.length, reads: offsets().length }).toEqual({ count: 299, reads });
    expect(ids).toEqual(server.map((item) => item.id));
  });

  it.each([false, true])('keeps post 51 when shifted past the check (late insert: %s)', async (lateInsert) => {
    const server = makePostPage(300, 1);
    serveFeed(server);
    const feed = await openFeed();
    await feed.fetchNextPage();
    if (lateInsert) {
      await feed.fetchNextPage();
      const live = makePostFeedItem({ id: 'post-301' });
      server.unshift(live);
      mergeFeedItem('viewer', live, true);
    }
    // Move post 51 to offset 48, just outside the range starting at 49.
    server.splice(29, lateInsert ? 3 : 2);
    await feed.fetchNextPage();
    expect(feed.getCurrentResult().data?.map((row) => row.id)).toContain('post-51');
    await refreshFeedFirstPage('viewer');
    expect(await finishPaging(feed)).toEqual(server.map((item) => item.id));
  });

  it('does not discard the second page when a full page of inserts shifts it past the check', async () => {
    const server = makePostPage(300, 1);
    serveFeed(server);
    const feed = await openFeed();
    await feed.fetchNextPage();
    const original = feed.getCurrentResult().data;
    server.unshift(...makePostPage(50, 301));
    await feed.fetchNextPage();
    expect(feed.getCurrentResult().data).toEqual(original);
  });

  it.each(['before', 'after'])(
    'keeps a realtime insert %s SELECT while recovering a missed DELETE #51',
    async (when) => {
      const server = makePostPage(300, 1);
      serveFeed(server);
      const feed = await openFeed();
      await feed.fetchNextPage();
      server.splice(50, 1);
      await refreshFeedFirstPage('viewer');
      vi.mocked(fetchSocialFeed).mockImplementationOnce(async (limit, offset) => {
        const rows = server.slice(offset, offset + limit);
        const live = makePostFeedItem({ id: 'live' });
        server.unshift(live);
        mergeFeedItem('viewer', live, true);
        return when === 'before' ? server.slice(offset, offset + limit) : rows;
      });

      const ids = await finishPaging(feed);
      expect({ count: ids.length, reads: offsets().length }).toEqual({ count: 300, reads: 9 });
      expect(ids).toEqual(server.map((item) => item.id));
    },
  );

  it('reads just the head on reconnect and reports the new item to the pill', async () => {
    queryClient.mount();
    onTestFinished(() => queryClient.unmount());
    const server = makePostPage(150);
    serveFeed(server);
    const feed = await openFeed();
    restoreThreePages();
    expect(feed.getCurrentResult().data).toHaveLength(150);
    vi.mocked(fetchSocialFeed).mockClear();
    onlineManager.setOnline(false);
    server.unshift(makePostFeedItem({ id: 'new' }));
    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const added = await refreshFeedFirstPage('viewer');

    expect({ offsets: offsets(), added }).toEqual({ offsets: [0], added: 1 });
    expect(feed.getCurrentResult().data).toHaveLength(151);
    expect(feed.getCurrentResult().data?.at(-1)?.id).toBe('post-149');
  });

  it('keeps all persisted pages when opening Social offline', async () => {
    restoreThreePages();
    onlineManager.setOnline(false);
    trimFeedCache('viewer');
    const feed = new InfiniteQueryObserver(queryClient, socialFeedQuery('viewer'));
    onTestFinished(feed.subscribe(() => {}));

    expect(feed.getCurrentResult().data).toHaveLength(150);
    expect(fetchSocialFeed).not.toHaveBeenCalled();
  });

  it('finds an older post after a coupon disappears from a full page', async () => {
    const coupons = Array.from({ length: 50 }, (_, i) => makeCouponFeedItem({ id: `coupon-${i}` }));
    vi.mocked(fetchSocialFeed).mockResolvedValueOnce(coupons).mockResolvedValueOnce([makePostFeedItem()]);
    const feed = await openFeed();
    removeFeedItem('coupon', 'coupon-3');

    if (feed.getCurrentResult().hasNextPage) await feed.fetchNextPage();
    const items = feed.getCurrentResult().data ?? [];
    expect(filterFeedItems(items, 'post').map((item) => item.id)).toEqual(['post-1']);
    expect(items).toHaveLength(50);
    expect(vi.mocked(fetchSocialFeed).mock.calls).toEqual([
      [50, 0, 'viewer'],
      [50, 49, 'viewer'],
    ]);
    expect(feed.getCurrentResult().hasNextPage).toBe(false);
  });

  it('does not request another page when an insert brings a complete feed to 50 items', async () => {
    vi.mocked(fetchSocialFeed).mockResolvedValueOnce(makePostPage(49)).mockResolvedValueOnce([]);
    const feed = await openFeed();
    mergeFeedItem('viewer', makePostFeedItem({ id: 'new' }), true);

    if (feed.getCurrentResult().hasNextPage) await feed.fetchNextPage();
    expect(feed.getCurrentResult().data).toHaveLength(50);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
  });

  it('continues past overlapping pages after a removal and a first-page refresh on resume', async () => {
    // A missed insert shifted post-49 onto the second page. Resuming reveals the new post.
    vi.mocked(fetchSocialFeed)
      .mockResolvedValueOnce(makePostPage(50))
      .mockResolvedValueOnce(makePostPage(50, 49))
      .mockResolvedValueOnce([makePostFeedItem({ id: 'new' }), ...makePostPage(49)])
      .mockResolvedValueOnce(makePostPage(2, 98));
    const feed = await openFeed();
    await feed.fetchNextPage();
    removeFeedItem('post', 'post-58');
    expect(await refreshFeedFirstPage('viewer')).toBe(1);

    if (feed.getCurrentResult().hasNextPage) await feed.fetchNextPage();
    const ids = feed.getCurrentResult().data?.map((item) => item.id) ?? [];
    expect(ids[0]).toBe('new');
    expect(ids).not.toContain('post-58');
    expect(ids.at(-1)).toBe('post-99');
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    // The logical offset is 99. Verify the last known row at 98 in the same request.
    expect(queryClient.getQueryData<FeedPages>(feedKey)?.pageParams).toEqual([0, 50, 99]);
    expect(offsets()).toEqual([0, 50, 0, 98]);
  });
});
