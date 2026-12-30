type NotificationRealtimeRow = {
  id?: unknown;
  is_read?: unknown;
  type?: unknown;
};

export type NotificationRealtimePayload = {
  eventType?: unknown;
  new?: NotificationRealtimeRow;
  old?: NotificationRealtimeRow;
};

export type UnreadCountAction =
  | { type: 'realtime'; payload: NotificationRealtimePayload }
  | { type: 'mark-one-read'; notificationId: string; wasUnread: boolean }
  | { type: 'mark-all-read'; readIds: Set<string> }
  | { type: 'reconcile'; count: number; unreadIds?: Set<string> };

export interface UnreadCountState {
  count: number;
  seenUnreadNotificationIds: Set<string>;
  countedDownNotificationIds: Set<string>;
}

export function createUnreadCountState(count = 0): UnreadCountState {
  return {
    count: normalizeCount(count),
    seenUnreadNotificationIds: new Set(),
    countedDownNotificationIds: new Set(),
  };
}

export function reduceUnreadCountState(
  state: UnreadCountState,
  action: UnreadCountAction,
): UnreadCountState {
  switch (action.type) {
    case 'reconcile':
      // A recount can finish before the realtime echoes of confirmed reads.
      return {
        count: normalizeCount(action.count),
        seenUnreadNotificationIds:
          action.unreadIds && action.unreadIds.size <= action.count
            ? action.unreadIds
            : new Set(),
        countedDownNotificationIds: state.countedDownNotificationIds,
      };
    case 'mark-all-read': {
      // Only ids known at press time belong to the batch. Keep later arrivals
      // and remember the reads so their realtime echoes cannot consume them.
      const remaining = new Set(state.seenUnreadNotificationIds);
      for (const id of action.readIds) remaining.delete(id);
      return {
        count: remaining.size,
        seenUnreadNotificationIds: remaining,
        countedDownNotificationIds: action.readIds,
      };
    }
    case 'mark-one-read':
      return action.wasUnread ? decrement(state, action.notificationId) : state;
    case 'realtime':
      return applyRealtimePayload(state, action.payload);
    default:
      return state;
  }
}

function applyRealtimePayload(
  state: UnreadCountState,
  payload: NotificationRealtimePayload,
) {
  const eventType = typeof payload.eventType === 'string'
    ? payload.eventType
    : '';

  if (eventType === 'INSERT') {
    return payload.new?.is_read === false
      ? increment(state, getNotificationId(payload.new))
      : state;
  }

  if (eventType === 'UPDATE') {
    if (payload.old?.is_read === false && payload.new?.is_read === true) {
      return decrement(state, getNotificationId(payload.new) ?? getNotificationId(payload.old));
    }

    if (payload.old?.is_read === true && payload.new?.is_read === false) {
      return increment(state, getNotificationId(payload.new));
    }
  }

  if (eventType === 'DELETE' && payload.old?.is_read === false) {
    return decrement(state, getNotificationId(payload.old));
  }

  return state;
}

function increment(state: UnreadCountState, notificationId: string | null) {
  if (!notificationId) {
    return {
      ...state,
      count: state.count + 1,
    };
  }

  if (state.seenUnreadNotificationIds.has(notificationId)) {
    return state;
  }

  const seenUnreadNotificationIds = new Set(state.seenUnreadNotificationIds);
  const countedDownNotificationIds = new Set(state.countedDownNotificationIds);
  seenUnreadNotificationIds.add(notificationId);
  countedDownNotificationIds.delete(notificationId);

  return {
    count: state.count + 1,
    seenUnreadNotificationIds,
    countedDownNotificationIds,
  };
}

function decrement(state: UnreadCountState, notificationId: string | null) {
  const seenUnreadNotificationIds = new Set(state.seenUnreadNotificationIds);
  const countedDownNotificationIds = new Set(state.countedDownNotificationIds);

  if (notificationId) {
    if (countedDownNotificationIds.has(notificationId)) {
      return state;
    }

    seenUnreadNotificationIds.delete(notificationId);
    countedDownNotificationIds.add(notificationId);
  }

  return {
    // A bulk update may echo rows older than the cached page. A different id
    // cannot consume any of the unread deliveries we still know about.
    count: Math.max(state.count - 1, seenUnreadNotificationIds.size),
    seenUnreadNotificationIds,
    countedDownNotificationIds,
  };
}

function getNotificationId(row: NotificationRealtimeRow | undefined) {
  return typeof row?.id === 'string' && row.id.length > 0 ? row.id : null;
}

function normalizeCount(count: number) {
  return Number.isFinite(count) ? Math.max(Math.trunc(count), 0) : 0;
}
