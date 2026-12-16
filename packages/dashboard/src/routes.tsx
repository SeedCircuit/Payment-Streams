import { Routes, Route } from 'react-router';
import { AppShell } from './components/layout/AppShell.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { StreamsPage } from './pages/StreamsPage.js';
import { StreamDetailPage } from './pages/StreamDetailPage.js';
import { CreateStreamPage } from './pages/CreateStreamPage.js';
import { CreateStreamV1Page } from './pages/CreateStreamV1Page.js';
import { V1StreamsPage } from './pages/V1StreamsPage.js';
import { V1StreamDetailPage } from './pages/V1StreamDetailPage.js';
import { EscrowsPage } from './pages/EscrowsPage.js';
import { EscrowDetailPage } from './pages/EscrowDetailPage.js';
import { CreateEscrowPage } from './pages/CreateEscrowPage.js';
import { FlowsPage } from './pages/FlowsPage.js';
import { BatchPage } from './pages/BatchPage.js';
import { InboxPage } from './pages/InboxPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { PoliciesPage } from './pages/PoliciesPage.js';
import { ExecutionLogsPage } from './pages/ExecutionLogsPage.js';
import { ExecutorStatusPage } from './pages/ExecutorStatusPage.js';
import { DistributionsPage } from './pages/DistributionsPage.js';
import { CreateBatchStreamPage } from './pages/CreateBatchStreamPage.js';
import { BatchInvitePage } from './pages/BatchInvitePage.js';
import { CreateReservedStreamPage } from './pages/CreateReservedStreamPage.js';
import { ReservedStreamPage } from './pages/ReservedStreamPage.js';
import { NotFoundPage } from './pages/NotFoundPage.js';
import { FeatureGate } from './components/common/FeatureGate.js';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/streams" element={<FeatureGate feature="v2" fallbackTo="/v1/streams"><StreamsPage /></FeatureGate>} />
        <Route path="/streams/:sender/:streamId" element={<FeatureGate feature="v2" fallbackTo="/v1/streams"><StreamDetailPage /></FeatureGate>} />
        <Route path="/create" element={<FeatureGate feature="v2" fallbackTo="/reserved/new"><CreateStreamPage /></FeatureGate>} />
        <Route path="/v1/streams" element={<FeatureGate feature="v1"><V1StreamsPage /></FeatureGate>} />
        <Route path="/v1/streams/:id" element={<FeatureGate feature="v1"><V1StreamDetailPage /></FeatureGate>} />
        <Route path="/v1/create" element={<FeatureGate feature="v1"><CreateStreamV1Page /></FeatureGate>} />
        <Route path="/reserved/new" element={<FeatureGate feature="distributions" fallbackTo="/v1/create"><CreateReservedStreamPage /></FeatureGate>} />
        <Route path="/reserved/:batchId" element={<FeatureGate feature="distributions"><ReservedStreamPage /></FeatureGate>} />
        <Route path="/v1/escrows" element={<FeatureGate feature="vault"><EscrowsPage /></FeatureGate>} />
        <Route path="/v1/escrows/create" element={<FeatureGate feature="vault"><CreateEscrowPage /></FeatureGate>} />
        <Route path="/v1/escrows/:id" element={<FeatureGate feature="vault"><EscrowDetailPage /></FeatureGate>} />
        <Route path="/flows" element={<FeatureGate feature="flows"><FlowsPage /></FeatureGate>} />
        <Route path="/distributions" element={<FeatureGate feature="distributions"><DistributionsPage /></FeatureGate>} />
        <Route path="/distributions/new" element={<FeatureGate feature="distributions"><CreateBatchStreamPage /></FeatureGate>} />
        <Route path="/distributions/invite/:streamId" element={<FeatureGate feature="distributions"><BatchInvitePage /></FeatureGate>} />
        <Route path="/batch" element={<FeatureGate feature="v2"><BatchPage /></FeatureGate>} />
        <Route path="/inbox" element={<FeatureGate feature="inbox"><InboxPage /></FeatureGate>} />
        <Route path="/policies" element={<FeatureGate feature="policies"><PoliciesPage /></FeatureGate>} />
        <Route path="/execution-logs" element={<FeatureGate feature="policies"><ExecutionLogsPage /></FeatureGate>} />
        <Route path="/executor" element={<FeatureGate feature="policies"><ExecutorStatusPage /></FeatureGate>} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
