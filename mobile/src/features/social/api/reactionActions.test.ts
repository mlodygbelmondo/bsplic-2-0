import { dehydrate, hydrate, QueryClient, QueryObserver } from '@tanstack/react-query';
import type { PersistedClient } from '@tanstack/react-query-persist-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { serializeQueryCache, shouldPersistQuery } from '@/lib/query-persistence';
import { toast } from '@/lib/toast';
import type { SocialComment, SocialFeedItem } from '@/types/database';
import { createComposerDraft } from '../compose/composerDraft';
import { flattenFeedPages, type FeedPages } from '../lib/feedList';
import { makePostFeedItem } from '../lib/testFactories';
import { addSocialComment, toggleCommentReaction, toggleItemReaction } from './actions';
import { refreshFeedFirstPage, removeFeedItem } from './cache';
import { socialKeys } from './keys';
import { socialCommentsQuery, socialItemQuery } from './queries';
import { addComment, fetchComments, fetchSocialFeed, fetchSocialFeedItem, toggleReaction } from './social';

const viewer = vi.hoisted(() => ({ id: 'A' as string | null }));
vi.mock('@/features/auth/auth-store', () => ({
  useAuthStore: { getState: () => ({ user: viewer.id ? { id: viewer.id } : null }) },
}));
vi.mock('@/features/coupon/coupon-store', () => ({ couponActions: {} }));
vi.mock('@/lib/connectivity', () => ({ OFFLINE_WRITE_MESSAGE: 'offline' }));
vi.mock('@/lib/query-client', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return { queryClient: new QueryClient(), PAGE_DATA_QUERY_OPTIONS: { refetchOnMount: 'always' } };
});
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../images', () => ({ uploadSocialImage: vi.fn() }));
vi.mock('./social', () => ({
  addComment: vi.fn(),
  fetchComments: vi.fn(),
  fetchSocialFeed: vi.fn(),
  fetchSocialFeedItem: vi.fn(),
  toggleReaction: vi.fn(),
}));

const postId = 'post-1';
const commentId = 'comment-1';
type Reaction = Pick<SocialFeedItem, 'my_reaction' | 'reactions'>;
const heart = { my_reaction: 'heart', reactions: { heart: 2 } } as const;
const none = { my_reaction: null, reactions: { heart: 1 } };

function seed(userId: string, reaction: Reaction, content = 'Treść') {
  const item = makePostFeedItem({ ...reaction, id: postId, content });
  queryClient.setQueryData<FeedPages>(socialKeys.feed(userId), { pages: [[item]], pageParams: [0] });
  queryClient.setQueryData(socialKeys.item('post', postId, userId), { ...item });
  queryClient.setQueryData<SocialComment[]>(socialKeys.comments('post', postId, userId), [
    {
      ...reaction,
      id: commentId,
      content,
      username: 'Test',
      user_id: 'author',
      parent_id: null,
      created_at: item.created_at,
    },
  ]);
}

function offlineCopy() {
  const saved = serializeQueryCache({
    buster: 'test',
    timestamp: Date.now(),
    clientState: dehydrate(queryClient, { shouldDehydrateQuery: shouldPersistQuery }),
  });
  const restored = new QueryClient();
  hydrate(restored, (JSON.parse(saved) as PersistedClient).clientState);
  return restored;
}

afterEach(() => {
  queryClient.clear();
  viewer.id = 'A';
  vi.resetAllMocks();
});

describe.each(['item', 'comment'])('Social %s reactions', (target) => {
  const toggle = () =>
    target === 'item' ? toggleItemReaction('post', postId, 'heart') : toggleCommentReaction(commentId, 'heart');
  const rows = (userId: string, client = queryClient) =>
    target === 'item'
      ? [
          flattenFeedPages(client.getQueryData<FeedPages>(socialKeys.feed(userId))!)[0],
          client.getQueryData<SocialFeedItem>(socialKeys.item('post', postId, userId))!,
        ]
      : client.getQueryData<SocialComment[]>(socialKeys.comments('post', postId, userId))!;
  const read = (userId: string, client = queryClient) =>
    rows(userId, client).map(({ my_reaction, reactions }) => ({ my_reaction, reactions }));
  const copies = (reaction: Reaction) => (target === 'item' ? [reaction, reaction] : [reaction]);

  it('does not apply a late rollback to the next profile or its offline copy', async () => {
    seed('A', heart);
    const request = Promise.withResolvers<null>();
    vi.mocked(toggleReaction).mockReturnValueOnce(request.promise);
    const pending = toggle();
    expect(read('A')).toEqual(copies(none));
    viewer.id = null;
    queryClient.clear();
    viewer.id = 'B';
    seed('B', none);
    request.reject(new Error('failed'));
    await pending;

    expect({ visible: read('B'), restored: read('B', offlineCopy()) }).toEqual({
      visible: copies(none),
      restored: copies(none),
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('rolls back the initiating viewer only and ignores their repeated tap', async () => {
    seed('A', heart);
    seed('B', heart);
    vi.mocked(toggleReaction).mockRejectedValueOnce(new Error('failed'));
    const pending = toggle();
    const repeated = toggle();
    const during = { a: read('A'), b: read('B') };
    await Promise.all([pending, repeated]);
    expect(during).toEqual({ a: copies(none), b: copies(heart) });
    expect(read('A')).toEqual(copies(heart));
    expect(read('B')).toEqual(copies(heart));
    expect(toggleReaction).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('reconciles the initiating viewer even when another viewer was cached first', async () => {
    seed('B', none);
    seed('A', heart);
    vi.mocked(toggleReaction).mockResolvedValueOnce('heart');
    const pending = toggle();
    const during = { a: read('A'), b: read('B') };
    await pending;
    expect(during).toEqual({ a: copies(none), b: copies(none) });
    expect(read('A')).toEqual(copies(heart));
    expect(read('B')).toEqual(copies(none));
  });

  it('rolls back unchanged reactions without undoing an unrelated edit by the same viewer', async () => {
    seed('A', heart);
    vi.mocked(toggleReaction).mockRejectedValueOnce(new Error('failed'));
    const pending = toggle();
    seed('A', none, 'Zmieniona treść');
    await pending;
    expect(read('A')).toEqual(copies(heart));
    for (const row of rows('A')) expect(row.content).toBe('Zmieniona treść');
  });

  it('does not restore the last heart into a rebuilt cache with the same viewer ID', async () => {
    seed('A', { my_reaction: 'heart', reactions: { heart: 1 } });
    vi.mocked(toggleReaction).mockRejectedValueOnce(new Error('failed'));
    const pending = toggle();
    queryClient.clear();
    const fresh = { my_reaction: null, reactions: null };
    seed('A', fresh);
    await pending;
    expect(read('A')).toEqual(copies(fresh));
  });

  it.each(['failure', 'success'])(
    'preserves a newer server count on late %s even with the same emoji',
    async (outcome) => {
      seed('A', heart);
      if (outcome === 'failure') vi.mocked(toggleReaction).mockRejectedValueOnce(new Error('failed'));
      else vi.mocked(toggleReaction).mockResolvedValueOnce('heart');
      const pending = toggle();
      const fresh = { my_reaction: null, reactions: { heart: 7 } };
      seed('A', fresh);
      await pending;
      expect(read('A')).toEqual(copies(fresh));
    },
  );

  it('lets B react independently while A is pending and ignores the stale success', async () => {
    seed('A', heart);
    const request = Promise.withResolvers<'heart'>();
    vi.mocked(toggleReaction).mockReturnValueOnce(request.promise).mockResolvedValueOnce(null);
    const pending = toggle();
    viewer.id = 'B';
    seed('B', heart);
    await toggle();
    request.resolve('heart');
    await pending;
    expect(vi.mocked(toggleReaction).mock.calls.map(([params]) => params.userId)).toEqual(['A', 'B']);
    expect(read('B')).toEqual(copies(none));
  });
});

it.each([true, false])(
  'keeps the successful retry and newer draft after a delayed thread read (cached: %s)',
  async (cached) => {
    seed('A', none);
    const page = Promise.withResolvers<SocialFeedItem[]>();
    vi.mocked(fetchSocialFeed).mockReturnValueOnce(page.promise);
    const refresh = refreshFeedFirstPage('A');
    const key = socialKeys.comments('post', postId, 'A');
    const existing = queryClient.getQueryData<SocialComment[]>(key)!;
    const posted = { ...existing[0], id: 'comment-2', content: 'Drugi' };
    if (!cached) queryClient.removeQueries({ queryKey: key });
    const slow = Promise.withResolvers<SocialComment[]>();
    vi.mocked(fetchComments)
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce([...existing, posted]);
    const thread = new QueryObserver(queryClient, socialCommentsQuery('post', postId, 'A'));
    const unsubscribe = thread.subscribe(() => {});
    try {
      const composer = createComposerDraft();
      composer.setContent('Drugi');
      const send = (text: string) => addSocialComment('post', postId, text);
      vi.mocked(addComment).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('comment-2');
      await expect(composer.submit(send)).rejects.toThrow('offline');
      expect(composer.store.getState().draft.content).toBe('Drugi');
      const retry = composer.submit(send);
      composer.setContent('Trzeci');
      await new Promise((resolve) => setTimeout(resolve, 0));
      slow.resolve(existing);
      await retry;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(composer.store.getState().draft.content).toBe('Trzeci');
      expect(thread.getCurrentResult().data?.map((row) => row.id)).toEqual(['comment-1', 'comment-2']);
      expect(flattenFeedPages(queryClient.getQueryData<FeedPages>(socialKeys.feed('A'))!)[0].comment_count).toBe(2);
      page.resolve([makePostFeedItem({ ...heart, id: postId, comment_count: 1 })]);
      await refresh;
      for (const client of [queryClient, offlineCopy()]) {
        expect(client.getQueryData<SocialComment[]>(key)?.map((row) => row.id)).toEqual(['comment-1', 'comment-2']);
        const row = { ...heart, comment_count: 2 };
        expect(flattenFeedPages(client.getQueryData<FeedPages>(socialKeys.feed('A'))!)[0]).toMatchObject(row);
        expect(client.getQueryData(socialKeys.item('post', postId, 'A'))).toMatchObject(row);
      }
      expect(fetchComments).toHaveBeenCalledTimes(2);
      expect(addComment).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  },
);

it('does not resurrect a removed post on late failed write', async () => {
  seed('A', heart);
  const detail = Promise.withResolvers<SocialFeedItem>();
  vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(detail.promise);
  const observer = new QueryObserver(queryClient, socialItemQuery('post', postId, 'A'));
  const close = observer.subscribe(() => {});
  close();
  const old = Promise.withResolvers<null>();
  vi.mocked(toggleReaction).mockReturnValueOnce(old.promise);
  const write = toggleItemReaction('post', postId, 'heart');
  removeFeedItem('post', postId);
  old.reject(new Error('late'));
  await write;
  detail.resolve(makePostFeedItem({ id: postId, ...heart }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fetchSocialFeedItem).toHaveBeenCalledTimes(1);
  for (const client of [queryClient, offlineCopy()]) {
    expect(flattenFeedPages(client.getQueryData<FeedPages>(socialKeys.feed('A'))!)).toEqual([]);
    expect(client.getQueryData(socialKeys.item('post', postId, 'A'))).toBeNull();
  }
});

it('keeps the newer reaction when a closed detail screen finishes reading', async () => {
  seed('A', none);
  const old = Promise.withResolvers<SocialFeedItem>();
  vi.mocked(fetchSocialFeedItem).mockReturnValueOnce(old.promise);
  const observer = new QueryObserver(queryClient, socialItemQuery('post', postId, 'A'));
  const close = observer.subscribe(() => {});
  close();
  vi.mocked(fetchSocialFeed).mockResolvedValueOnce([makePostFeedItem({ id: postId, ...heart })]);
  await refreshFeedFirstPage('A');
  old.resolve(makePostFeedItem({ id: postId, ...none }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(offlineCopy().getQueryData(socialKeys.item('post', postId, 'A'))).toMatchObject(heart);
});

it('keeps the second acknowledged toggle when an earlier page returns last', async () => {
  seed('A', none);
  vi.mocked(toggleReaction).mockResolvedValueOnce('heart').mockResolvedValueOnce(null);
  await toggleItemReaction('post', postId, 'heart');
  const stale = Promise.withResolvers<SocialFeedItem[]>();
  vi.mocked(fetchSocialFeed).mockReturnValueOnce(stale.promise);
  const refresh = refreshFeedFirstPage('A');
  await Promise.resolve();
  expect(fetchSocialFeed).toHaveBeenCalledTimes(1);
  await toggleItemReaction('post', postId, 'heart');
  stale.resolve([makePostFeedItem({ ...heart, id: postId })]);
  await refresh;
  for (const client of [queryClient, offlineCopy()]) {
    expect(flattenFeedPages(client.getQueryData<FeedPages>(socialKeys.feed('A'))!)[0]).toMatchObject(none);
    expect(client.getQueryData(socialKeys.item('post', postId, 'A'))).toMatchObject(none);
  }
  expect(toggleReaction).toHaveBeenCalledTimes(2);
});
