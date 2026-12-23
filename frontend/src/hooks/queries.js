import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { queryKeys } from '../lib/queryClient';

// Every query passes { silent: true } where the client supports it so cached
// background refetches don't flash the global LoadingContext overlay.

// Central query-key builders for the migrated pages. Keys are plain arrays so
// they can be used directly with queryClient.setQueryData / invalidateQueries.
export const productKeys = {
  all: ['products'],
  list: (filters) => ['products', filters],
  detail: (id) => ['product', id],
};

export const orderKeys = {
  all: ['orders'],
  detail: (id) => ['order', id],
};

export const walletKeys = {
  all: ['wallet'],
  balance: ['wallet', 'balance'],
  transactions: (filters) => ['wallet', 'transactions', filters],
};

export const notificationKeys = {
  all: ['notifications'],
  list: (filters) => ['notificationList', filters],
  count: ['notificationCount'],
};

export const messageKeys = {
  all: ['messages'],
  list: (filters) => ['messages', filters],
  unreadCount: ['unreadCount'],
};

export const farmerKeys = {
  all: ['farmers'],
  profile: (id) => ['farmer', id],
};

export const settingsKeys = {
  all: ['settings'],
};

export const adminKeys = {
  all: ['admin'],
  dashboard: ['admin', 'dashboard'],
};

export const useWalletBalance = (options) =>
  useQuery({ queryKey: queryKeys.wallet, queryFn: () => api.getWallet({ silent: true }), ...options });

export const useCurrentUser = (options) =>
  useQuery({ queryKey: queryKeys.currentUser, queryFn: () => api.getCurrentUser({ silent: true }), ...options });

export const useCategories = (options) =>
  useQuery({ queryKey: queryKeys.categories, queryFn: () => api.getCategories({ silent: true }), staleTime: 10 * 60_000, ...options });

export const useRates = (options) =>
  useQuery({ queryKey: queryKeys.rates, queryFn: () => api.getXlmRate({ silent: true }), staleTime: 60_000, ...options });

export const useFavoritesQuery = (options) =>
  useQuery({ queryKey: queryKeys.favorites, queryFn: () => api.getFavorites({}, { silent: true }), ...options });

export const useUnreadCount = (options) =>
  useQuery({ queryKey: queryKeys.unreadCount, queryFn: () => api.getUnreadMessageCount({ silent: true }), refetchInterval: 60_000, ...options });

/** Placing an order changes the buyer's balance, order list and product stock. */
export function usePlaceOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, idempotencyKey }) => api.placeOrder(body, idempotencyKey),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: queryKeys.wallet });
      qc.invalidateQueries({ queryKey: queryKeys.orders });
      const productId = variables?.body?.product_id ?? variables?.body?.productId;
      if (productId != null) {
        qc.invalidateQueries({ queryKey: productKeys.detail(productId) });
      }
    },
  });
}

export function useToggleFavorite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ productId, favorite }) => (favorite ? api.addFavorite(productId) : api.removeFavorite(productId)),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.favorites }),
  });
}

/** Unread notification count; the bell and the notifications page both read this key. */
export const useNotificationCount = (options) =>
  useQuery({
    queryKey: queryKeys.notificationCount,
    queryFn: () => api.getUnreadNotificationCount(),
    select: (res) => Number(res?.count ?? res?.data?.count ?? 0) || 0,
    ...options,
  });

/** Mark one notification (pass id) or all (no id) read. Optimistic; rolled back on error. */
export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id) => (id == null ? api.markAllNotificationsRead() : api.markNotificationRead(id)),
    onMutate: async (id) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: queryKeys.notificationCount }),
        qc.cancelQueries({ queryKey: ['notificationList'] }),
      ]);
      const now = new Date().toISOString();
      const prevCount = qc.getQueryData(queryKeys.notificationCount);
      const prevLists = qc.getQueriesData({ queryKey: ['notificationList'] });
      const markItem = (n) => ((id == null || n.id === id) && !n.read_at ? { ...n, read_at: now } : n);
      qc.setQueriesData({ queryKey: ['notificationList'] }, (old) => old && {
        ...old,
        pages: old.pages.map((p) => ({ ...p, data: (p?.data || []).map(markItem) })),
      });
      if (id == null) qc.setQueryData(queryKeys.notificationCount, { count: 0 });
      return { prevCount, prevLists };
    },
    onError: (_err, _id, ctx) => {
      if (!ctx) return;
      qc.setQueryData(queryKeys.notificationCount, ctx.prevCount);
      ctx.prevLists.forEach(([key, data]) => qc.setQueryData(key, data));
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: queryKeys.notificationCount });
      qc.invalidateQueries({ queryKey: ['notificationList'] });
    },
  });
}

/** Replaces the `messages:read` window event: mark-read callers invalidate the count. */
export function useInvalidateUnreadCount() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: queryKeys.unreadCount });
}

/**
 * Apply an SSE order event directly to the cached order list/detail instead of
 * keeping a parallel local-state copy. Falls back to invalidation when the
 * cache has no matching entry yet.
 */
export function useApplyOrderEvent() {
  const qc = useQueryClient();
  return (event) => {
    const order = event?.order ?? event?.data ?? event;
    if (!order || order.id == null) {
      qc.invalidateQueries({ queryKey: orderKeys.all });
      return;
    }
    qc.setQueryData(orderKeys.detail(order.id), (old) => (old ? { ...old, ...order } : order));
    qc.setQueriesData({ queryKey: orderKeys.all }, (old) => {
      if (!old) return old;
      const apply = (list) => list.map((o) => (o.id === order.id ? { ...o, ...order } : o));
      if (Array.isArray(old)) return apply(old);
      if (Array.isArray(old.pages)) {
        return { ...old, pages: old.pages.map((p) => (Array.isArray(p) ? apply(p) : { ...p, data: apply(p?.data || []) })) };
      }
      if (Array.isArray(old.data)) return { ...old, data: apply(old.data) };
      return old;
    });
  };
}

/**
 * Apply an SSE stock event to the cached product detail/list so stock badges
 * stay in sync without local state.
 */
export function useApplyStockEvent() {
  const qc = useQueryClient();
  return (event) => {
    const productId = event?.productId ?? event?.product_id ?? event?.id;
    const stock = event?.stock ?? event?.quantity ?? event?.available;
    if (productId == null || stock == null) {
      qc.invalidateQueries({ queryKey: productKeys.all });
      return;
    }
    qc.setQueryData(productKeys.detail(productId), (old) => (old ? { ...old, stock, quantity: stock } : old));
    qc.setQueriesData({ queryKey: productKeys.all }, (old) => {
      if (!old) return old;
      const apply = (list) => list.map((p) => (p.id === productId ? { ...p, stock, quantity: stock } : p));
      if (Array.isArray(old)) return apply(old);
      if (Array.isArray(old.pages)) {
        return { ...old, pages: old.pages.map((p) => (Array.isArray(p) ? apply(p) : { ...p, data: apply(p?.data || []) })) };
      }
      if (Array.isArray(old.data)) return { ...old, data: apply(old.data) };
      return old;
    });
  };
}
