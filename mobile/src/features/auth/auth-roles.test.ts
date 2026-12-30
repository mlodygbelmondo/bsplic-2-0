import type { User } from '@supabase/supabase-js';
import { act, createElement, Fragment, useLayoutEffect, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Role = 'admin' | 'moderator' | 'user';
type Reply = { data: unknown; error: Error | null };
interface TextProps {
  children?: ReactNode;
}
interface ButtonProps extends TextProps {
  accessibilityRole?: string;
  accessibilityLabel?: string;
}

const world = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  /** Texts and tabs mounted right now. */
  shown: [] as string[],
  network: (_state: { isConnected: boolean; isInternetReachable: boolean }) => {},
  auth: (_event: string, _session: { user: { id: string } } | null) => {},
  children: ({ children }: TextProps) => children,
  nothing: () => null,
}));

function useShown(label: string | false) {
  useLayoutEffect(() => {
    if (!label) return;
    world.shown.push(label);
    return () => void world.shown.splice(world.shown.indexOf(label), 1);
  }, [label]);
}

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener() {} },
  Pressable: world.children,
  ScrollView: world.children,
  View: world.children,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: world.children },
  Easing: { out: world.nothing },
  useSharedValue: () => ({}),
  useAnimatedStyle: world.nothing,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@react-native-community/netinfo', () => ({
  default: {
    addEventListener(listener: typeof world.network) {
      world.network = listener;
    },
  },
}));
vi.mock('expo-router', () => ({
  router: {},
  useNavigation: () => ({}),
  useLocalSearchParams: () => ({}),
  Redirect: ({ href }: { href: string }) => (useShown(`redirect ${href}`), null),
}));
vi.mock('lucide-react-native', () => {
  const menu = ['Lightbulb', 'LogOut', 'Moon', 'Plus', 'Send', 'Sun', 'X'];
  const panel = ['BadgePlus', 'Bot', 'LayoutDashboard', 'ListChecks', 'MoreHorizontal', 'PlusCircle', 'Tag', 'Vote'];
  return Object.fromEntries([...menu, ...panel].map((name) => [name, world.nothing]));
});
vi.mock('@/theme', () => ({
  createStyles: () => () => ({}),
  useScheme: () => 'light',
  useTheme: () => ({ colors: {} }),
}));
vi.mock('@/ui', () => ({
  Avatar: world.nothing,
  Glass: world.children,
  OverlayScreen: world.children,
  PressScale: ({ accessibilityRole, accessibilityLabel }: ButtonProps) => (
    useShown(accessibilityRole === 'tab' && `tab ${accessibilityLabel}`), null
  ),
  Text: ({ children }: TextProps) => (useShown([children].flat().join('')), null),
  useOverlayClose: world.nothing,
}));
vi.mock('@/features/shell/AppHeader', () => ({ AppHeader: world.nothing }));
vi.mock('@/features/admin/components/AdminChrome', () => ({
  AdminChromeContext: world.children,
  AdminTabScroll: world.children,
}));
vi.mock('@/features/admin/components/Confetti', () => ({ ConfettiOverlay: world.nothing }));
vi.mock('@/features/admin/components/MoreSections', () => ({ MoreSections: world.nothing }));
vi.mock('@/features/admin/tabs/AgentRunsTab', () => ({ AgentRunsTab: world.nothing }));
vi.mock('@/features/admin/tabs/BonusCampaignsTab', () => ({ BonusCampaignsTab: world.nothing }));
vi.mock('@/features/admin/tabs/CategoriesTab', () => ({ CategoriesTab: world.nothing }));
vi.mock('@/features/admin/tabs/CreateBetTab', () => ({ CreateBetTab: world.nothing }));
vi.mock('@/features/admin/tabs/DashboardTab', () => ({ DashboardTab: world.nothing }));
vi.mock('@/features/admin/tabs/EniuBotTab', () => ({ EniuBotTab: world.nothing }));
vi.mock('@/features/admin/tabs/FeaturePollsTab', () => ({ FeaturePollsTab: world.nothing }));
vi.mock('@/features/admin/tabs/ManageBetsTab', () => ({ ManageBetsTab: world.nothing }));
vi.mock('@/features/admin/tabs/ProposalsTab', () => ({ ProposalsTab: world.nothing }));
vi.mock('@/lib/env', () => ({ env: {} }));
vi.mock('@/lib/haptics', () => ({ haptics: {} }));
vi.mock('@/lib/preferences', () => ({ usePreferences: () => 'dark' }));
vi.mock('@/lib/toast', () => ({ toast: {} }));
vi.mock('@/lib/query-client', () => ({
  queryClient: { clear() {}, async refetchQueries() {} },
  queryPersister: { async removeClient() {} },
}));
vi.mock('@/lib/storage', () => ({
  kv: { remove: (key: string) => world.disk.delete(key) },
  secureKv: { getString: (key: string) => world.disk.get(key) },
  readJson: (key: string) => structuredClone(world.disk.get(key) ?? null),
  writeJson: (key: string, value: unknown) => world.disk.set(key, structuredClone(value)),
}));

const readProfile = vi.fn<(userId: string) => Promise<Reply>>();
const readRoles = vi.fn<(userId: string) => Promise<Reply>>();
vi.mock('@/lib/supabase', () => ({
  AUTH_STORAGE_KEY: 'session',
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: JSON.parse(String(world.disk.get('session'))) }, error: null }),
      onAuthStateChange(listener: typeof world.auth) {
        world.auth = listener;
      },
    },
    from: (table: string) => ({
      select: () => ({
        eq: (_column: string, userId: string) =>
          table === 'profiles' ? { single: () => readProfile(userId) } : readRoles(userId),
      }),
    }),
  },
}));

const profile = (username: string, balance = 100): Reply => ({ data: { username, balance }, error: null });
const roles = (...list: Role[]): Reply => ({ data: list.map((role) => ({ role })), error: null });
const failed: Reply = { data: null, error: new Error('Network request failed') };

interface Root {
  render: (element: ReactElement) => void;
  unmount: () => void;
}
const { createRoot } = await vi.importActual<{ createRoot: (host: EventTarget) => Root }>('react-dom/client');
let root: Root | undefined;

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

function signIn(userId: string) {
  const session = { access_token: 'token', refresh_token: 'token', user: { id: userId } };
  world.disk.set('session', JSON.stringify(session));
  return session;
}

/** A new process with the menu and the admin panel open. */
async function launch(online = true) {
  await act(() => root?.unmount());
  vi.resetModules();
  const { startAuth } = await import('./auth-store');
  const { MenuSheet } = await import('@/features/shell/MenuSheet');
  const { AdminScreen } = await import('@/features/admin/AdminScreen');
  world.network({ isConnected: online, isInternetReachable: online });
  startAuth();
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: window });
  const next = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument }));
  root = next;
  await act(() => next.render(createElement(Fragment, null, createElement(MenuSheet), createElement(AdminScreen))));
  await settle();
}

async function reconnect() {
  world.network({ isConnected: false, isInternetReachable: false });
  world.network({ isConnected: true, isInternetReachable: true });
  await settle();
}

async function switchAccount(userId: string) {
  world.auth('SIGNED_OUT', null);
  await settle();
  world.auth('SIGNED_IN', signIn(userId));
  await settle();
}

/** The menu's panel link, then what the panel itself shows. */
const access = () =>
  world.shown.filter((label) => ['Admin', 'Propozycje'].includes(label) || /^(tab|redirect) /.test(label)).sort();
const ADMIN = ['Admin', 'tab Bonusy', 'tab Propozycje', 'tab Utwórz zakład', 'tab Więcej', 'tab Zarządzaj'];
const MODERATOR = ['Propozycje', 'tab Propozycje'];
const NONE = ['redirect /'];

describe('menu and panel access after a role change', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', { HTMLIFrameElement: class {} });
    world.disk.clear();
    signIn('ada');
    readProfile.mockResolvedValue(profile('Ada'));
  });

  afterEach(async () => {
    await act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each<{ was: Role[]; now: Role[]; before: string[]; after: string[] }>([
    { was: ['admin', 'user'], now: ['user'], before: ADMIN, after: NONE },
    { was: ['admin'], now: [], before: ADMIN, after: NONE },
    { was: ['moderator'], now: [], before: MODERATOR, after: NONE },
    { was: ['admin', 'moderator'], now: ['moderator'], before: ADMIN, after: MODERATOR },
  ])('takes away $was -> $now at once and after an offline start when only the profile read fails', async (roleChange) => {
    readRoles.mockResolvedValue(roles(...roleChange.was));
    await launch();
    expect(access()).toEqual(roleChange.before);

    readProfile.mockResolvedValue(failed);
    readRoles.mockResolvedValue(roles(...roleChange.now));
    await reconnect();
    expect(access()).toEqual(roleChange.after);
    expect(world.shown).toEqual(expect.arrayContaining(['Ada', '100.00 zł']));

    readRoles.mockResolvedValue(failed);
    await launch(false);
    expect(access()).toEqual(roleChange.after);
    expect(world.shown).toEqual(expect.arrayContaining(['Ada', '100.00 zł']));
  });

  it.each([
    { read: 'arrives', profileReply: profile('Ada', 142), balance: '142.00 zł' },
    { read: 'fails too', profileReply: failed, balance: '100.00 zł' },
  ])('keeps the known access when the roles read fails and the profile $read', async ({ profileReply, balance }) => {
    readRoles.mockResolvedValue(roles('admin'));
    await launch();
    readProfile.mockResolvedValue(profileReply);
    readRoles.mockResolvedValue(failed);
    await reconnect();
    expect(access()).toEqual(ADMIN);
    expect(world.shown).toContain(balance);

    readProfile.mockResolvedValue(failed);
    await launch(false);
    expect(access()).toEqual(ADMIN);
  });

  it('adds a role only together with a profile', async () => {
    readRoles.mockResolvedValue(roles('user'));
    await launch();
    readProfile.mockResolvedValue(failed);
    readRoles.mockResolvedValue(roles('admin'));
    await reconnect();
    expect(access()).toEqual(NONE);
    readProfile.mockResolvedValue(profile('Ada'));
    await reconnect();
    expect(access()).toEqual(ADMIN);
  });

  it.each(['connection', 'account'])('ignores a late answer from the previous %s', async (previous) => {
    readRoles.mockResolvedValue(roles('admin'));
    await launch();
    const late = Promise.withResolvers<Reply>();
    readProfile.mockReturnValueOnce(late.promise);
    readRoles.mockResolvedValueOnce(roles('user'));
    await reconnect();
    if (previous === 'account') await switchAccount('bea');
    else await reconnect();
    expect(access()).toEqual(ADMIN);
    late.resolve(failed);
    await settle();
    expect(access()).toEqual(ADMIN);
    await launch(false);
    expect(access()).toEqual(ADMIN);
  });

  it('never applies the roles read for one account to another', async () => {
    readRoles.mockResolvedValue(roles('admin'));
    await launch();
    const late = Promise.withResolvers<Reply>();
    readProfile.mockReturnValueOnce(late.promise);
    readRoles.mockResolvedValueOnce(roles('user'));
    await reconnect();
    const { useAuthStore } = await import('./auth-store');
    await act(() => useAuthStore.setState({ user: { id: 'bea' } as User }));
    late.resolve(failed);
    await settle();
    expect(access()).toEqual(ADMIN);
  });
});
