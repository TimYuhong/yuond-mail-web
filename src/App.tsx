import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useAuth } from './context/AuthContext';
import { AppShell } from './components/AppShell';
import { InboxDrawer } from './components/InboxDrawer';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { AliasesPage } from './pages/AliasesPage';
import { VaultPage } from './pages/VaultPage';
import { AccountsPage } from './pages/AccountsPage';
import { AccountDetailPage } from './pages/AccountDetailPage';
import { AuditPage } from './pages/AuditPage';
import { LogsPage } from './pages/LogsPage';
import { SettingsPage } from './pages/SettingsPage';

export default function App() {
  const { booting, authenticated } = useAuth();

  if (booting) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center"
        style={{ backgroundColor: 'var(--ds-surface-page)' }}
      >
        <Loader2
          className="size-6 animate-spin"
          strokeWidth={1.7}
          style={{ color: 'var(--ds-text-muted)' }}
        />
      </div>
    );
  }

  if (!authenticated) {
    return <LoginPage />;
  }

  return (
    <HashRouter>
      <AppShell>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/aliases" element={<AliasesPage />} />
          <Route path="/vault" element={<VaultPage />} />
          <Route path="/accounts" element={<AccountsPage />} />
          <Route path="/accounts/:id" element={<AccountDetailPage />} />
          <Route path="/logs" element={<LogsPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppShell>
      <InboxDrawer />
    </HashRouter>
  );
}
