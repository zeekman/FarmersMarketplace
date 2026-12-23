import React, { Suspense, lazy } from 'react';
import { Routes, Route, Navigate, NavLink, useLocation } from 'react-router-dom';

const ProductsTab = lazy(() => import('./dashboard/ProductsTab'));
const OrdersTab = lazy(() => import('./dashboard/OrdersTab'));
const AnalyticsTab = lazy(() => import('./dashboard/AnalyticsTab'));
const PromotionsTab = lazy(() => import('./dashboard/PromotionsTab'));
const AuctionsTab = lazy(() => import('./dashboard/AuctionsTab'));
const EarningsTab = lazy(() => import('./dashboard/EarningsTab'));
const CooperativeTab = lazy(() => import('./dashboard/CooperativeTab'));

const TABS = [
  { path: 'products', label: 'Products', Component: ProductsTab },
  { path: 'orders', label: 'Orders', Component: OrdersTab },
  { path: 'analytics', label: 'Analytics', Component: AnalyticsTab },
  { path: 'promotions', label: 'Promotions', Component: PromotionsTab },
  { path: 'auctions', label: 'Auctions', Component: AuctionsTab },
  { path: 'earnings', label: 'Earnings', Component: EarningsTab },
  { path: 'cooperative', label: 'Cooperative', Component: CooperativeTab },
];

const TabFallback = () => (
  <div className="dashboard-tab-loading" role="status" aria-live="polite">
    Loading…
  </div>
);

export default function Dashboard() {
  const location = useLocation();

  return (
    <div className="dashboard-page">
      <nav className="dashboard-tabs" role="tablist" aria-label="Dashboard sections">
        {TABS.map(({ path, label }) => (
          <NavLink
            key={path}
            to={`/dashboard/${path}`}
            role="tab"
            className={({ isActive }) =>
              `dashboard-tab${isActive ? ' dashboard-tab--active' : ''}`
            }
            aria-current={location.pathname.startsWith(`/dashboard/${path}`) ? 'page' : undefined}
          >
            {label}
          </NavLink>
        ))}
      </nav>

      <div className="dashboard-content">
        <Suspense fallback={<TabFallback />}>
          <Routes>
            <Route index element={<Navigate to="products" replace />} />
            {TABS.map(({ path, Component }) => (
              <Route key={path} path={path} element={<Component />} />
            ))}
            <Route path="*" element={<Navigate to="products" replace />} />
          </Routes>
        </Suspense>
      </div>
    </div>
  );
}
