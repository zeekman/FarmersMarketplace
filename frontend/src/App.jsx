import React, { lazy, Suspense, useEffect, useContext, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider, useAuth } from './context/AuthContext';
import { FavoritesProvider } from './context/FavoritesContext';
import { CompareProvider } from './context/CompareContext';
import { NetworkProvider } from './context/NetworkContext';
import { LoadingProvider, LoadingContext } from './context/LoadingContext';
import { ThemeProvider } from './context/ThemeContext';
import { toast } from './utils/toast';
import { setLoadingCallback, setLogoutCallback, setEmailNotVerifiedCallback } from './api/client';
import ErrorBoundary from './components/ErrorBoundary';
import { RouteErrorBoundary } from './components/RouteErrorBoundary';
import Navbar from './components/Navbar';
import AnnouncementBanner from './components/AnnouncementBanner';
import EmailVerificationBanner from './components/EmailVerificationBanner';
import SeedBackupBanner from './components/SeedBackupBanner';
import LoadingSpinner from './components/LoadingSpinner';
import PageLoader from './components/PageLoader';
import UpdatePrompt from './components/UpdatePrompt';
import OfflineBanner from './components/OfflineBanner';
import { queryClient } from './lib/queryClient';
import { startOutboxSync } from './utils/draftOutbox';
import { getLocaleDirection } from './i18n';
import { initSentry } from './utils/sentry';

const ReactQueryDevtools = import.meta.env.DEV
  ? lazy(() => import('@tanstack/react-query-devtools').then(m => ({ default: m.ReactQueryDevtools })))
  : () => null;

const LoginPage = lazy(() => import('./pages/Auth').then(m => ({ default: m.LoginPage })));
const RegisterPage = lazy(() => import('./pages/Auth').then(m => ({ default: m.RegisterPage })));
const ForgotPasswordPage = lazy(() => import('./pages/PasswordReset').then(m => ({ default: m.ForgotPasswordPage })));
const ResetPasswordPage = lazy(() => import('./pages/PasswordReset').then(m => ({ default: m.ResetPasswordPage })));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmail').then(m => ({ default: m.VerifyEmailPage })));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Marketplace = lazy(() => import('./pages/Marketplace'));
const Compare = lazy(() => import('./pages/Compare'));
const ProductDetail = lazy(() => import('./pages/ProductDetail'));
const Wallet = lazy(() => import('./pages/Wallet'));
const Orders = lazy(() => import('./pages/Orders'));
const Disputes = lazy(() => import('./pages/Disputes'));
const DisputeDetail = lazy(() => import('./pages/DisputeDetailPage'));
const Subscriptions = lazy(() => import('./pages/Subscriptions'));
const FarmerProfile = lazy(() => import('./pages/FarmerProfile'));
const AdminDashboard = lazy(() => import('./pages/AdminDashboard'));
const AddressBook = lazy(() => import('./pages/AddressBook'));
const Settings = lazy(() => import('./pages/Settings'));
const AccountRecovery = lazy(() => import('./pages/Settings').then(m => ({ default: m.AccountRecovery })));
const BackupPhrase = lazy(() => import('./pages/BackupPhrase'));
const Messages = lazy(() => import('./pages/Messages'));
const Notifications = lazy(() => import('./pages/Notifications'));
const Auctions = lazy(() => import('./pages/AuctionsPage'));
const AuctionDetail = lazy(() => import('./pages/AuctionsPage').then(m => ({ default: m.AuctionDetailPage })));
const NotFound = lazy(() => import('./pages/NotFound'));

function RoleMismatch({ role }) {
  useEffect(() => {
    toast.error(`This page is for ${role}s only`);
  }, [role]);
  return <Navigate to="/" replace />;
}

function PrivateRoute({ children, role }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <PageLoader />;
  if (!user) return <Navigate to="/login" replace state={{ from: location }} />;
  if (role && user.role !== role) return <RoleMismatch role={role} />;
  return children;
}

function Home() {
  const { user, loading } = useAuth();
  if (loading) return <PageLoader />;
  if (!user) return <Navigate to="/login" />;
  if (user.role === 'admin') return <Navigate to="/admin" />;
  return <Navigate to={user.role === 'farmer' ? '/dashboard' : '/marketplace'} />;
}

function AppContent() {
  const { startLoading, stopLoading } = useContext(LoadingContext);
  const { logout, user } = useAuth();
  const location = useLocation();
  const { i18n } = useTranslation();
  const [showVerifyBanner, setShowVerifyBanner] = useState(false);

  useEffect(() => {
    setLoadingCallback((isStart) => isStart ? startLoading() : stopLoading());
    setLogoutCallback(logout);
    setEmailNotVerifiedCallback(() => setShowVerifyBanner(true));
  }, [startLoading, stopLoading, logout]);

  // Keep document dir/lang in sync with the active i18n language
  useEffect(() => {
    const apply = (lng) => {
      document.documentElement.setAttribute('dir', getLocaleDirection(lng));
      document.documentElement.setAttribute('lang', lng);
    };
    apply(i18n.language);
    i18n.on('languageChanged', apply);
    return () => i18n.off('languageChanged', apply);
  }, [i18n]);

  // Announce page changes to screen readers
  useEffect(() => {
    const announcer = document.getElementById('page-announcer');
    if (announcer) announcer.textContent = `Navigated to ${document.title}`;
  }, [location.pathname]);

  return (
    <>
      <a
        href="#main-content"
        className="skip-link"
        onClick={() => document.getElementById('main-content')?.focus()}
      >
        Skip to main content
      </a>
      <AnnouncementBanner />
      {showVerifyBanner && <EmailVerificationBanner email={user?.email} onDismiss={() => setShowVerifyBanner(false)} />}
      <SeedBackupBanner />
      <Navbar />
      <LoadingSpinner />
      <UpdatePrompt />
      <OfflineBanner />
      <main id="main-content" tabIndex={-1} style={{ paddingTop: 24, outline: 'none' }}>
        <Suspense fallback={<PageLoader />}>
          <RouteErrorBoundary>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/marketplace" element={<Marketplace />} />
            <Route path="/compare" element={<Compare />} />
            <Route path="/auctions" element={<Auctions />} />
            <Route path="/auctions/:id" element={<AuctionDetail />} />
            <Route path="/product/:id" element={<ProductDetail />} />
            <Route path="/wallet" element={<PrivateRoute><Wallet /></PrivateRoute>} />
            <Route path="/orders" element={<PrivateRoute><Orders /></PrivateRoute>} />
            <Route path="/subscriptions" element={<PrivateRoute><Subscriptions /></PrivateRoute>} />
            <Route path="/farmer/:id" element={<FarmerProfile />} />
            <Route path="/dashboard" element={<PrivateRoute role="farmer"><Dashboard /></PrivateRoute>} />
            <Route path="/admin" element={<PrivateRoute role="admin"><AdminDashboard /></PrivateRoute>} />
            <Route path="/disputes" element={<PrivateRoute><Disputes /></PrivateRoute>} />
            <Route path="/disputes/:id" element={<PrivateRoute><DisputeDetail /></PrivateRoute>} />
            <Route path="/addresses" element={<PrivateRoute><AddressBook /></PrivateRoute>} />
            <Route path="/address-book" element={<PrivateRoute><AddressBook /></PrivateRoute>} />
            <Route path="/settings" element={<PrivateRoute><Settings /></PrivateRoute>} />
            <Route path="/recover" element={<AccountRecovery />} />
            <Route path="/backup-phrase" element={<PrivateRoute><BackupPhrase /></PrivateRoute>} />
            <Route path="/account-recovery" element={<PrivateRoute><AccountRecovery /></PrivateRoute>} />
            <Route path="/messages" element={<PrivateRoute><Messages /></PrivateRoute>} />
            <Route path="/notifications" element={<PrivateRoute><Notifications /></PrivateRoute>} />
            <Route path="*" element={<NotFound />} />
          </Routes>
          </RouteErrorBoundary>
        </Suspense>
      </main>
    </>
  );
}

function App() {
  useEffect(() => {
    initSentry();
    startOutboxSync();
  }, []);

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <NetworkProvider>
            <AuthProvider>
              <FavoritesProvider>
                <CompareProvider>
                  <LoadingProvider>
                    <AppContent />
                  </LoadingProvider>
                </CompareProvider>
              </FavoritesProvider>
            </AuthProvider>
          </NetworkProvider>
        </ThemeProvider>
        {import.meta.env.DEV && (
          <Suspense fallback={null}>
            <ReactQueryDevtools initialIsOpen={false} />
          </Suspense>
        )}
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
