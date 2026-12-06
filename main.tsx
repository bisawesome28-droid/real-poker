import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import './index.css';
import { queryClient } from './lib/supabase';
import { AuthProvider, useAuth } from './lib/auth';
import { AppShell } from './components/AppShell';
import { Spinner } from './components/ui';
import { ForgotPassword, Landing, Legal, Login, Register, UpdatePassword } from './pages/Auth';
import { Home } from './pages/Home';
import { CreateLeague, JoinLeague, LeagueDashboard, LeagueInvite, LeagueMembers, LeagueSessions, LeagueSettings, LeaguesList } from './pages/Leagues';
import { Play, SessionInvite } from './pages/Play';
import { HostPage, SessionPage } from './pages/Session';
import { PaymentDetail, Payments, Reviews } from './pages/Payments';
import { Account, Notifications, PaymentContacts, PrivacySettings, ProfileSettings, ReliabilityPage, SecuritySettings, StatsPage } from './pages/Account';

// Unauthenticated users are sent to sign-in and returned to the exact destination (e.g. a QR invitation) afterwards.
function RequireAuth({ children }: { children: React.ReactNode }) {
  const { session, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Spinner />;
  if (!session) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return <>{children}</>;
}

function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/update-password" element={<UpdatePassword />} />
      <Route path="/legal" element={<Legal />} />
      <Route element={<RequireAuth><AppShell /></RequireAuth>}>
        <Route path="/home" element={<Home />} />
        <Route path="/leagues" element={<LeaguesList />} />
        <Route path="/leagues/new" element={<CreateLeague />} />
        <Route path="/leagues/join" element={<JoinLeague />} />
        <Route path="/leagues/:id" element={<LeagueDashboard />} />
        <Route path="/leagues/:id/members" element={<LeagueMembers />} />
        <Route path="/leagues/:id/settings" element={<LeagueSettings />} />
        <Route path="/leagues/:id/sessions" element={<LeagueSessions />} />
        <Route path="/invite/league/:token" element={<LeagueInvite />} />
        <Route path="/invite/session/:token" element={<SessionInvite />} />
        <Route path="/play" element={<Play />} />
        <Route path="/session/:id" element={<SessionPage />} />
        <Route path="/session/:id/host" element={<HostPage />} />
        <Route path="/payments" element={<Payments />} />
        <Route path="/payments/reviews" element={<Reviews />} />
        <Route path="/payments/:id" element={<PaymentDetail />} />
        <Route path="/account" element={<Account />} />
        <Route path="/account/stats" element={<StatsPage />} />
        <Route path="/account/reliability" element={<ReliabilityPage />} />
        <Route path="/account/profile" element={<ProfileSettings />} />
        <Route path="/account/payment-contacts" element={<PaymentContacts />} />
        <Route path="/account/privacy" element={<PrivacySettings />} />
        <Route path="/account/security" element={<SecuritySettings />} />
        <Route path="/notifications" element={<Notifications />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthProvider><BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}><App /></BrowserRouter></AuthProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
