import { Children, isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toast } from '@/lib/toast';
import type { SocialImageAttachment } from '../images';
import { PostComposerSheet } from './PostComposerSheet';
import { postDraftActions } from './postDraftStore';

const { auth, pick, compress, upload, createPost, refetch } = await vi.hoisted(async () => {
  const { createStore } = await import('zustand/vanilla');
  const auth = createStore(() => ({ user: { id: 'A' } }));
  return { auth, pick: vi.fn(), compress: vi.fn(), upload: vi.fn(), createPost: vi.fn(), refetch: vi.fn() };
});

// Run a single render per opening, with the real sheet handlers, draft store and publish action.
const cleanups: (() => void)[] = [];
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: (mount: () => void | (() => void)) => {
    const cleanup = mount();
    if (cleanup) cleanups.push(cleanup);
  },
}));
vi.mock('zustand', () => ({ useStore: (store: { getState(): unknown }) => store.getState() }));
vi.mock('@/features/auth/auth-store', () => ({
  useAuthStore: auth,
  useProfile: () => null,
  useUserId: () => auth.getState().user.id,
}));
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: pick }));
vi.mock('../images', () => ({ compressSocialImage: compress, uploadSocialImage: upload }));
vi.mock('../api/social', () => ({ createPost }));
vi.mock('../api/cache', () => ({ trimFeedCache: vi.fn() }));
vi.mock('@/lib/query-client', () => ({ queryClient: { refetchQueries: refetch } }));
vi.mock('@/lib/connectivity', () => ({ useIsOffline: () => false }));
vi.mock('@/features/coupon/coupon-store', () => ({ couponActions: {} }));
vi.mock('@/lib/haptics', () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('expo-router', () => ({
  router: { canGoBack: () => true, back: vi.fn() },
  useNavigation: () => ({ isFocused: () => true }),
}));
vi.mock('react-native', () => ({ TextInput: 'Input', View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/theme', () => ({ createStyles: () => () => ({}) }));
vi.mock('@/ui', () => ({ Text: 'Text' }));
vi.mock('../components/socialColors', () => ({ social: {} }));
vi.mock('../mentions/useMentionAutocomplete', () => ({ useMentionAutocomplete: () => ({}) }));
vi.mock('../mentions/MentionSuggestions', () => ({}));
vi.mock('./ComposerHeader', () => ({ ComposerHeader: 'Header' }));
vi.mock('./ComposerControls', () => ({
  AddPhotoButton: 'Photo',
  PublishButton: 'Publish',
  CharacterCounter: 'Counter',
}));
vi.mock('./ComposerAvatar', () => ({ ComposerAvatar: 'Avatar' }));
vi.mock('./ImagePreview', () => ({ ImagePreview: 'Preview' }));

function openSheet() {
  const buttons = new Map<string, () => void>();
  const visit = (node: ReactNode) => {
    if (
      !isValidElement<{
        children?: ReactNode;
        accessibilityLabel?: string;
        onPress?: () => void;
        onClose?: () => void;
      }>(node)
    )
      return;
    const { children, accessibilityLabel, onPress, onClose } = node.props;
    if (onClose) buttons.set('close', onClose);
    if (accessibilityLabel && onPress) buttons.set(accessibilityLabel, onPress);
    Children.forEach(children, visit);
  };
  visit(PostComposerSheet());
  return {
    attach: buttons.get('Dodaj zdjęcie do posta')!,
    publish: buttons.get('Opublikuj post')!,
    close: buttons.get('close')!,
    unmount: () => cleanups.splice(0).forEach((cleanup) => cleanup()),
  };
}

const imageA = { uri: 'file:///a.jpg', width: 10, height: 10, sizeBytes: 120 };
const imageB = { ...imageA, uri: 'file:///b.jpg' };
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  auth.setState({ user: { id: 'A' } });
  postDraftActions.reset();
  pick.mockResolvedValue({ canceled: false, assets: [{ ...imageA, type: 'image' }] });
});

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('Social post editor', () => {
  it.each(['A', 'B'])('keeps the photo chosen by %s after reopening while A is compressing', async (id) => {
    const slow = Promise.withResolvers<SocialImageAttachment>();
    compress.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(imageB);
    const sheet = openSheet();
    sheet.attach();
    await flush();
    expect(compress).toHaveBeenCalledTimes(1);
    sheet.close();
    sheet.unmount();
    auth.setState({ user: { id } });
    pick.mockResolvedValueOnce({ canceled: false, assets: [{ ...imageB, type: 'image' }] });
    openSheet().attach();
    await flush();
    expect(postDraftActions.store.getState().draft.image).toEqual(imageB);
    slow.resolve(imageA);
    await flush();
    expect(postDraftActions.store.getState().draft.image).toEqual(imageB);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'unmount', 'switch'] as const)('discards an unfinished selection on %s alone', async (step) => {
    const slow = Promise.withResolvers<SocialImageAttachment>();
    compress.mockReturnValueOnce(slow.promise);
    const sheet = openSheet();
    sheet.attach();
    await flush();
    if (step === 'switch') auth.setState({ user: { id: 'B' } });
    else sheet[step]();
    slow.resolve(imageA);
    await flush();
    expect(postDraftActions.store.getState().draft.image).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('does not resurrect a closed selection after the next picker is cancelled', async () => {
    const slow = Promise.withResolvers<SocialImageAttachment>();
    compress.mockReturnValueOnce(slow.promise);
    const sheet = openSheet();
    sheet.attach();
    await flush();
    sheet.close();
    sheet.unmount();
    pick.mockResolvedValueOnce({ canceled: true });
    openSheet().attach();
    await flush();
    slow.resolve(imageA);
    await flush();
    expect(postDraftActions.store.getState().draft.image).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('ignores a compression error after switching profiles without another selection', async () => {
    const slow = Promise.withResolvers<SocialImageAttachment>();
    compress.mockReturnValueOnce(slow.promise);
    openSheet().attach();
    await flush();
    auth.setState({ user: { id: 'B' } });
    slow.reject(new Error('A'));
    await flush();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('allows text edits while compressing and preserves an accepted photo across sheet openings', async () => {
    const slow = Promise.withResolvers<SocialImageAttachment>();
    compress.mockReturnValueOnce(slow.promise);
    const sheet = openSheet();
    sheet.attach();
    await flush();
    postDraftActions.setContent('Dopisane');
    slow.resolve(imageA);
    await flush();
    sheet.close();
    sheet.unmount();
    openSheet();
    expect(postDraftActions.store.getState().draft).toEqual({ content: 'Dopisane', image: imageA });
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('keeps current publish feedback and allows a retry after failure', async () => {
    postDraftActions.setContent('Post A');
    createPost.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('id');
    const sheet = openSheet();
    sheet.publish();
    await flush();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(postDraftActions.store.getState().draft.content).toBe('Post A');
    sheet.publish();
    await flush();
    expect(toast.success).toHaveBeenCalledWith('Post opublikowany');
    expect(postDraftActions.store.getState().draft.content).toBe('');
  });

  it.each(['upload', 'write', 'refresh', 'error', 'return to A'])(
    'ignores a stale post result during %s',
    async (step) => {
      const slow = Promise.withResolvers<string>();
      postDraftActions.setContent('Post A');
      if (step === 'upload') {
        postDraftActions.setImage(imageA);
        upload.mockReturnValueOnce(slow.promise);
      } else if (step === 'refresh') {
        createPost.mockResolvedValueOnce('id');
        refetch.mockReturnValueOnce(slow.promise);
      } else createPost.mockReturnValueOnce(slow.promise);
      const sheet = openSheet();
      sheet.publish();
      await flush();
      sheet.unmount();
      auth.setState({ user: { id: 'B' } });
      if (step === 'return to A') auth.setState({ user: { id: 'A' } });
      postDraftActions.setContent('Inny szkic');
      if (step === 'error') slow.reject(new Error('A'));
      else slow.resolve('id');
      await flush();
      expect(postDraftActions.store.getState().draft.content).toBe('Inny szkic');
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(createPost).toHaveBeenCalledTimes(step === 'upload' ? 0 : 1);
      expect(refetch).toHaveBeenCalledTimes(step === 'refresh' ? 1 : 0);
    },
  );
});
