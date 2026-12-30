import { dehydrate, hydrate, InfiniteQueryObserver, onlineManager, QueryClient } from '@tanstack/react-query';
import type { PersistedClient } from '@tanstack/react-query-persist-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { serializeQueryCache, shouldPersistQuery } from '@/lib/query-persistence';
import type { SocialFeedItem } from '@/types/database';
import { seedSocialItem } from '../api/cache';
import { socialFeedQuery, socialKeys } from '../api/queries';
import { fetchSocialFeed, fetchSocialFeedItem } from '../api/social';
import type { FeedPages } from '../lib/feedList';
import type { SocialRealtimeRow } from '../lib/realtimeCoalescer';
import { makePostFeedItem, makePostPage } from '../lib/testFactories';
import { useSocialRealtimeFeed } from './useSocialRealtimeFeed';

// A tab stays mounted on blur. Keep refs and clean up only the effects whose
// dependencies changed, including the shared channel's subscription.
const refs: { current: unknown }[] = [];
const effects: { deps?: readonly unknown[]; cleanup: void | (() => void) }[] = [];
let refIndex = 0;
let effectIndex = 0;
let active = true;
let unsubscribeFeed: (() => void) | undefined;
let status: (value: string) => void;
let receive: (payload: { new: SocialRealtimeRow }) => void;
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (current: unknown) => (refs[refIndex++] ??= { current }),
  useEffect: (mount: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = effectIndex++;
    const previous = effects[index];
    if (deps && previous?.deps?.length === deps.length && deps.every((v, i) => Object.is(v, previous.deps?.[i])))
      return;
    previous?.cleanup?.();
    effects[index] = { deps, cleanup: mount() };
  },
}));
vi.mock('@/lib/focus', () => ({ useScreenActive: () => active }));
vi.mock('@/lib/supabase', () => ({
  supabase: {
    channel: () => ({
      on(_event: string, _filter: unknown, handler: typeof receive) {
        receive = handler;
        return this;
      },
      subscribe(listener: typeof status) {
        status = listener;
        return this;
      },
    }),
    removeChannel: vi.fn(),
  },
}));
vi.mock('@/lib/query-client', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { networkMode: 'offlineFirst', retry: false, staleTime: 60_000 } },
  });
  return { queryClient, PAGE_DATA_QUERY_OPTIONS: { refetchOnMount: 'always' } };
});
vi.mock('../api/social', () => ({ fetchSocialFeed: vi.fn(), fetchSocialFeedItem: vi.fn() }));

function unmount() {
  unsubscribeFeed?.();
  unsubscribeFeed = undefined;
  effects.splice(0).forEach(({ cleanup }) => cleanup?.());
  refs.length = 0;
}

function FeedHarness() {
  const key = socialKeys.feed('viewer');
  if (!queryClient.getQueryData(key)) {
    queryClient.setQueryData<FeedPages>(
      key,
      { pages: [makePostPage(50), makePostPage(50, 50), makePostPage(50, 100)], pageParams: [0, 50, 100] },
      { updatedAt: Date.now() - 400_000 },
    );
  }
  const feed = new InfiniteQueryObserver(queryClient, socialFeedQuery('viewer'));
  unsubscribeFeed = feed.subscribe(() => {});
  const prepended = vi.fn();
  function Render(viewer = 'viewer', focused = true) {
    active = focused;
    refIndex = effectIndex = 0;
    useSocialRealtimeFeed(viewer, prepended);
  }
  Render();
  return { feed, prepended, render: Render };
}

function reactionEvent(operation: 'INSERT' | 'DELETE') {
  receive({ new: { target_type: 'post', target_id: 'post-0', source_table: 'social_reactions', operation } });
}

function reopenFeed() {
  const saved = serializeQueryCache({
    buster: 'test',
    timestamp: Date.now(),
    clientState: dehydrate(queryClient, { shouldDehydrateQuery: shouldPersistQuery }),
  });
  const restored = new QueryClient();
  hydrate(restored, (JSON.parse(saved) as PersistedClient).clientState);
  return new InfiniteQueryObserver(restored, socialFeedQuery('viewer')).getCurrentResult().data;
}

describe('Social HTTP catch-up while waiting for realtime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    queryClient.mount();
    vi.mocked(fetchSocialFeed).mockResolvedValue([makePostFeedItem({ id: 'new' }), ...makePostPage(49)]);
  });

  afterEach(() => {
    unmount();
    queryClient.unmount();
    queryClient.clear();
    onlineManager.setOnline(true);
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('reads one head per online period despite repeated channel failures', async () => {
    const { feed, prepended } = FeedHarness();
    status('CHANNEL_ERROR');
    status('TIMED_OUT');
    await vi.advanceTimersByTimeAsync(45_000);
    const beforeReconnect = vi.mocked(fetchSocialFeed).mock.calls.length;
    onlineManager.setOnline(false);
    await vi.advanceTimersByTimeAsync(1_000);
    onlineManager.setOnline(true);
    status('CHANNEL_ERROR');
    status('TIMED_OUT');
    await vi.advanceTimersByTimeAsync(60_000);

    expect({ beforeReconnect, calls: vi.mocked(fetchSocialFeed).mock.calls }).toEqual({
      beforeReconnect: 1,
      calls: [
        [50, 0, 'viewer'],
        [50, 0, 'viewer'],
      ],
    });
    expect(feed.getCurrentResult().data?.[0].id).toBe('new');
    expect(feed.getCurrentResult().data).toHaveLength(151);
    expect(prepended).toHaveBeenCalledTimes(1);
  });

  it('also catches up once when the channel stays silent', async () => {
    FeedHarness();
    await vi.advanceTimersByTimeAsync(106_000);
    expect(vi.mocked(fetchSocialFeed).mock.calls).toEqual([[50, 0, 'viewer']]);
  });

  describe('overlapping reads in one subscription', () => {
    const itemKey = socialKeys.item('post', 'post-0', 'viewer');
    const post = (hearts: number) => makePostFeedItem({ id: 'post-0', reactions: { heart: hearts } });
    const count = (rows?: SocialFeedItem[]) => rows?.find((row) => row.id === 'post-0')?.reactions?.heart;

    it.each([
      ['head', 'head', 1, 2],
      ['item', 'item', 1, 2],
      ['head', 'item', 1, 2],
      ['item', 'head', 1, 2],
      ['head', 'head', 2, 1],
      ['item', 'item', 2, 1],
      ['head', 'item', 2, 1],
      ['item', 'head', 2, 1],
    ] as const)(
      'starts %s first, receives %s first, goes from %i to %i hearts',
      async (first, arrives, old, latest) => {
        const { feed } = FeedHarness();
        seedSocialItem(feed.getCurrentResult().data![0], 'viewer');
        const head = Promise.withResolvers<SocialFeedItem[]>();
        const item = Promise.withResolvers<SocialFeedItem | null>();
        vi.mocked(fetchSocialFeed).mockReturnValueOnce(head.promise);
        vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(item.promise);
        const read = async (path: string) => {
          if (path === 'head') status('SUBSCRIBED');
          else reactionEvent('INSERT');
          await vi.advanceTimersByTimeAsync(250);
        };
        const finish = async (path: string) => {
          const row = post(path === first ? old : latest);
          if (path === 'head')
            head.resolve([row, { ...makePostPage(1, 1)[0], comment_count: 7 }, ...makePostPage(48, 2)]);
          else item.resolve(row);
          await vi.advanceTimersByTimeAsync(0);
        };
        await read(first);
        await read(first === 'head' ? 'item' : 'head');
        await finish(arrives);
        await finish(arrives === 'head' ? 'item' : 'head');
        await vi.advanceTimersByTimeAsync(11_000);
        const visible = feed.getCurrentResult().data;
        const detail = queryClient.getQueryData<SocialFeedItem>(itemKey);
        expect({ visible: count(visible), reopened: count(reopenFeed()), detail: detail?.reactions?.heart }).toEqual({
          visible: latest,
          reopened: latest,
          detail: latest,
        });
        expect(visible?.[1].comment_count).toBe(7);
        expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
        expect(fetchSocialFeedItem).toHaveBeenCalledTimes(1);
      },
    );

    it('does not restore a post removed by a newer page when the pending item returns', async () => {
      const { feed } = FeedHarness();
      seedSocialItem(feed.getCurrentResult().data![0], 'viewer');
      const item = Promise.withResolvers<SocialFeedItem | null>();
      vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(item.promise);
      vi.mocked(fetchSocialFeed).mockResolvedValueOnce(makePostPage(50, 1));
      reactionEvent('INSERT');
      await vi.advanceTimersByTimeAsync(250);
      status('SUBSCRIBED');
      await vi.advanceTimersByTimeAsync(0);
      expect(feed.getCurrentResult().data?.[0].id).toBe('post-1');
      item.resolve(post(1));
      await vi.advanceTimersByTimeAsync(11_000);
      expect(feed.getCurrentResult().data?.[0].id).toBe('post-1');
      expect(reopenFeed()?.[0].id).toBe('post-1');
      expect(queryClient.getQueryData(itemKey)).toBeNull();
    });

    it('applies a post deletion without waiting for an earlier reaction read', async () => {
      const { feed } = FeedHarness();
      seedSocialItem(feed.getCurrentResult().data![0], 'viewer');
      const old = Promise.withResolvers<SocialFeedItem>();
      vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(old.promise);
      reactionEvent('INSERT');
      await vi.advanceTimersByTimeAsync(250);
      receive({ new: { target_type: 'post', target_id: 'post-0', source_table: 'social_posts', operation: 'DELETE' } });
      await vi.advanceTimersByTimeAsync(500);
      expect(feed.getCurrentResult().data?.[0].id).toBe('post-1');
      old.resolve(post(1));
      await vi.advanceTimersByTimeAsync(250);
      expect(reopenFeed()?.[0].id).toBe('post-1');
      expect(queryClient.getQueryData(itemKey)).toBeNull();
      expect(fetchSocialFeedItem).toHaveBeenCalledTimes(1);
    });

    it('processes the second reaction after the first read settles', async () => {
      const { feed } = FeedHarness();
      const first = Promise.withResolvers<SocialFeedItem>();
      vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(first.promise).mockResolvedValueOnce(post(1));
      reactionEvent('INSERT');
      await vi.advanceTimersByTimeAsync(250);
      reactionEvent('DELETE');
      await vi.advanceTimersByTimeAsync(250);
      expect(fetchSocialFeedItem).toHaveBeenCalledTimes(1);
      first.resolve(post(2));
      await vi.advanceTimersByTimeAsync(250);
      expect([count(feed.getCurrentResult().data), count(reopenFeed())]).toEqual([1, 1]);
      expect(fetchSocialFeedItem).toHaveBeenCalledTimes(2);
    });
  });

  it.each([100, 300])('recovers DELETE #51 when the page arrives at %i ms and INSERT #301 at 250 ms', async (delay) => {
    const server = makePostPage(300, 1);
    vi.mocked(fetchSocialFeed).mockImplementation(async (limit, offset) => server.slice(offset, offset + limit));
    await queryClient.fetchInfiniteQuery(socialFeedQuery('viewer'));
    const { feed, prepended } = FeedHarness();
    await feed.fetchNextPage();
    expect(feed.getCurrentResult().data).toHaveLength(100);
    server.splice(50, 1);
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(0);

    const live = makePostFeedItem({ id: 'post-301' });
    vi.mocked(fetchSocialFeedItem).mockResolvedValueOnce(live);
    vi.mocked(fetchSocialFeed).mockImplementationOnce(async (limit, offset) => {
      server.unshift(live);
      receive({
        new: { target_type: 'post', target_id: 'post-301', source_table: 'social_posts', operation: 'INSERT' },
      });
      const selected = server.slice(offset, offset + limit);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return selected;
    });
    const page = feed.fetchNextPage();
    await vi.advanceTimersByTimeAsync(249);
    expect(feed.getCurrentResult().isFetchingNextPage).toBe(delay === 300);
    expect(prepended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(prepended).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    await page;

    for (let i = 0; i < 10 && feed.getCurrentResult().hasNextPage; i++) await feed.fetchNextPage();
    const { data, hasNextPage } = feed.getCurrentResult();
    const ids = data?.map((row) => row.id);
    expect({ count: ids?.length, reads: vi.mocked(fetchSocialFeed).mock.calls.length, hasNextPage }).toEqual({
      count: 300,
      reads: 9,
      hasNextPage: false,
    });
    expect(ids).toEqual(server.map((row) => row.id));
    expect(fetchSocialFeedItem).toHaveBeenCalledTimes(1);
  });

  it('coalesces a late subscription with the fallback but refreshes after a later gap', async () => {
    FeedHarness();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(2);
  });

  it('cancels the timer and reconnect listener on unmount', async () => {
    FeedHarness();
    unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchSocialFeed).not.toHaveBeenCalled();
  });

  it('does not wait for a slow head from a previous connection before catching up', async () => {
    const { feed } = FeedHarness();
    vi.mocked(fetchSocialFeed).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return makePostPage(50);
    });
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(1_000);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(2);
    expect(feed.getCurrentResult().data?.[0].id).toBe('new');
    await vi.advanceTimersByTimeAsync(100_000);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(2);
    expect(feed.getCurrentResult().data?.[0].id).toBe('new');
  });

  it('does not let a slow item from a previous connection block a new event for the same post', async () => {
    const old = Promise.withResolvers<ReturnType<typeof makePostFeedItem> | null>();
    const latest = makePostFeedItem({ id: 'post-0', reactions: { heart: 2 } });
    vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(old.promise).mockResolvedValueOnce(latest);
    const { feed } = FeedHarness();
    reactionEvent('INSERT');
    await vi.advanceTimersByTimeAsync(250);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    reactionEvent('INSERT');
    await vi.advanceTimersByTimeAsync(250);
    expect(feed.getCurrentResult().data?.[0].reactions?.heart).toBe(2);
    old.resolve(null);
    await vi.advanceTimersByTimeAsync(250);
    expect(feed.getCurrentResult().data?.[0]).toEqual(latest);
    expect(fetchSocialFeedItem).toHaveBeenCalledTimes(2);
  });

  describe.each(['item', 'head'])('stale %s read', (path) => {
    it.each(['offline', 'offline + tab', 'tab', 'A → B → A'])(
      'keeps new reactions after %s and accepts a later removal',
      async (transition) => {
        const release = Promise.withResolvers<void>();
        const earlier = makePostPage(50);
        earlier[0].reactions = { heart: 1 };
        const latest = makePostPage(50);
        latest[0].reactions = { heart: 2 };
        vi.mocked(fetchSocialFeed).mockResolvedValue(latest);
        vi.mocked(fetchSocialFeedItem).mockResolvedValue(latest[0]);
        const { feed, render } = FeedHarness();
        const hearts = () => feed.getCurrentResult().data?.[0].reactions?.heart;
        if (path === 'item') {
          vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(release.promise.then(() => earlier[0]));
          reactionEvent('INSERT');
        } else {
          vi.mocked(fetchSocialFeed).mockReturnValueOnce(release.promise.then(() => earlier));
          status('SUBSCRIBED');
        }
        await vi.advanceTimersByTimeAsync(250);
        expect(path === 'item' ? fetchSocialFeedItem : fetchSocialFeed).toHaveBeenCalledTimes(1);

        if (transition.includes('offline')) onlineManager.setOnline(false);
        if (transition.includes('tab')) render('viewer', false);
        if (transition === 'A → B → A') render('other');
        if (transition.includes('offline')) onlineManager.setOnline(true);
        render();
        // A direct profile switch can keep the shared channel open. Let the
        // returning viewer catch up without another SUBSCRIBED callback.
        if (transition === 'A → B → A') await vi.advanceTimersByTimeAsync(3_000);
        else status('SUBSCRIBED');
        if (path === 'head') reactionEvent('INSERT');
        await vi.advanceTimersByTimeAsync(250);
        expect(hearts()).toBe(2);
        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        const immediately = hearts();
        await vi.advanceTimersByTimeAsync(11_000);
        expect([immediately, hearts()]).toEqual([2, 2]);

        if (path === 'item') {
          vi.mocked(fetchSocialFeedItem).mockResolvedValueOnce(earlier[0]);
          reactionEvent('DELETE');
        } else {
          vi.mocked(fetchSocialFeed).mockResolvedValueOnce(earlier);
          status('SUBSCRIBED');
        }
        await vi.advanceTimersByTimeAsync(250);
        expect(hearts()).toBe(1);
      },
    );
  });

  it('keeps the newer reaction count when a previous subscription returns after reconnect', async () => {
    const old = Promise.withResolvers<ReturnType<typeof makePostPage>>();
    const latest = makePostPage(50);
    latest[0].reactions = { heart: 2 };
    vi.mocked(fetchSocialFeed).mockReturnValueOnce(old.promise).mockResolvedValueOnce(latest);
    FeedHarness();
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
    onlineManager.setOnline(false);
    unmount();
    onlineManager.setOnline(true);
    const { feed } = FeedHarness();
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getCurrentResult().data?.[0].reactions?.heart).toBe(2);

    const earlier = makePostPage(50);
    earlier[0].reactions = { heart: 1 };
    old.resolve(earlier);
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getCurrentResult().data?.[0].reactions?.heart).toBe(2);
    expect(feed.getCurrentResult().data).toHaveLength(150);
    expect(vi.mocked(fetchSocialFeed).mock.calls).toEqual([
      [50, 0, 'viewer'],
      [50, 0, 'viewer'],
    ]);
  });

  it('keeps a realtime update while the catch-up after reconnect is still pending', async () => {
    const old = Promise.withResolvers<ReturnType<typeof makePostPage>>();
    const next = Promise.withResolvers<ReturnType<typeof makePostPage>>();
    vi.mocked(fetchSocialFeed).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const latest = makePostPage(50);
    latest[0].reactions = { heart: 2 };
    vi.mocked(fetchSocialFeedItem).mockResolvedValueOnce(latest[0]);
    const { feed } = FeedHarness();
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(0);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    status('SUBSCRIBED');
    receive({
      new: { target_type: 'post', target_id: 'post-0', source_table: 'social_reactions', operation: 'INSERT' },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(feed.getCurrentResult().data?.[0].reactions?.heart).toBe(2);

    const earlier = makePostPage(50);
    earlier[0].reactions = { heart: 1 };
    old.resolve(earlier);
    await vi.advanceTimersByTimeAsync(0);
    const beforeCatchUp = feed.getCurrentResult().data?.[0].reactions?.heart;
    next.resolve(latest);
    await vi.advanceTimersByTimeAsync(0);
    expect(beforeCatchUp).toBe(2);
    expect(fetchSocialFeed).toHaveBeenCalledTimes(2);
    expect(feed.getCurrentResult().data?.[0].reactions?.heart).toBe(2);
  });

  it('keeps all pages offline and reads only once on a normal resubscription', async () => {
    onlineManager.setOnline(false);
    const { feed } = FeedHarness();
    await vi.advanceTimersByTimeAsync(106_000);
    expect(fetchSocialFeed).not.toHaveBeenCalled();
    expect(feed.getCurrentResult().data).toHaveLength(150);
    onlineManager.setOnline(true);
    status('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(106_000);
    expect(vi.mocked(fetchSocialFeed).mock.calls).toEqual([[50, 0, 'viewer']]);
    expect(feed.getCurrentResult().data).toHaveLength(151);
  });
});
