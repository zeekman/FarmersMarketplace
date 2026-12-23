import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../services/api';

const DASHBOARD_KEYS = {
  products: ['dashboard', 'products'],
  orders: ['dashboard', 'orders'],
  analytics: ['dashboard', 'analytics'],
  flashSales: ['dashboard', 'flashSales'],
  coupons: ['dashboard', 'coupons'],
  bundles: ['dashboard', 'bundles'],
  auctions: ['dashboard', 'auctions'],
  earnings: ['dashboard', 'earnings'],
  cooperative: ['dashboard', 'cooperative'],
};

export const useDashboardProducts = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.products, params],
    queryFn: async () => {
      const { data } = await api.get('/products', { params });
      return data;
    },
  });

export const useDashboardOrders = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.orders, params],
    queryFn: async () => {
      const { data } = await api.get('/orders', { params });
      return data;
    },
  });

export const useDashboardAnalytics = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.analytics, params],
    queryFn: async () => {
      const { data } = await api.get('/analytics/dashboard', { params });
      return data;
    },
  });

export const useDashboardFlashSales = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.flashSales, params],
    queryFn: async () => {
      const { data } = await api.get('/flash-sales', { params });
      return data;
    },
  });

export const useDashboardCoupons = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.coupons, params],
    queryFn: async () => {
      const { data } = await api.get('/coupons', { params });
      return data;
    },
  });

export const useDashboardBundles = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.bundles, params],
    queryFn: async () => {
      const { data } = await api.get('/bundles', { params });
      return data;
    },
  });

export const useDashboardAuctions = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.auctions, params],
    queryFn: async () => {
      const { data } = await api.get('/auctions', { params });
      return data;
    },
  });

export const useDashboardEarnings = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.earnings, params],
    queryFn: async () => {
      const { data } = await api.get('/creator/earnings', { params });
      return data;
    },
  });

export const useDashboardCooperative = (params = {}) =>
  useQuery({
    queryKey: [...DASHBOARD_KEYS.cooperative, params],
    queryFn: async () => {
      const { data } = await api.get('/cooperative', { params });
      return data;
    },
  });

export const useCreateProduct = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload) => {
      const { data } = await api.post('/products', payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.products }),
  });
};

export const useUpdateProduct = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...payload }) => {
      const { data } = await api.put(`/products/${id}`, payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.products }),
  });
};

export const useDeleteProduct = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id) => {
      const { data } = await api.delete(`/products/${id}`);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.products }),
  });
};

export const useUpdateOrderStatus = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, status }) => {
      const { data } = await api.patch(`/orders/${id}/status`, { status });
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.orders }),
  });
};

export const useCreateFlashSale = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload) => {
      const { data } = await api.post('/flash-sales', payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.flashSales }),
  });
};

export const useCreateCoupon = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload) => {
      const { data } = await api.post('/coupons', payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.coupons }),
  });
};

export const useCreateBundle = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload) => {
      const { data } = await api.post('/bundles', payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.bundles }),
  });
};

export const useCreateAuction = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload) => {
      const { data } = await api.post('/auctions', payload);
      return data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEYS.auctions }),
  });
};

export { DASHBOARD_KEYS };
