import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import Layout from './components/Layout';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Devices from './pages/Devices';
import DeviceDetail from './pages/DeviceDetail';
import Chargers from './pages/Chargers';
import ChargerDetail from './pages/ChargerDetail';
import Hybrids from './pages/Hybrids';
import HybridDetail from './pages/HybridDetail';
import Blacklist from './pages/Blacklist';
import BetaFirmware from './pages/BetaFirmware';
import StmFirmware from './pages/StmFirmware';
import EspFirmware from './pages/EspFirmware';
import Health from './pages/Health';
import Rollout from './pages/Rollout';
import Settings from './pages/Settings';
import Technicians from './pages/Technicians';
import ClientAccess from './pages/ClientAccess';
import './App.css';
import './theme.css';

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) {
    return <div className="loading-screen">Loading...</div>;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
};

const PublicRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) {
    return <div className="loading-screen">Loading...</div>;
  }

  if (isAuthenticated) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
};

function AppRoutes() {
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <PublicRoute>
            <Login />
          </PublicRoute>
        }
      />
      <Route
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route path="/" element={<Dashboard />} />
        <Route path="/devices" element={<Devices />} />
        <Route path="/devices/:userId/:deviceId" element={<DeviceDetail />} />
        <Route path="/chargers" element={<Chargers />} />
        <Route path="/chargers/:userId/:deviceId" element={<ChargerDetail />} />
        <Route path="/hybrids" element={<Hybrids />} />
        <Route path="/hybrids/:userId/:deviceId" element={<HybridDetail />} />
        <Route path="/blacklist" element={<Blacklist />} />
        <Route path="/beta-firmware" element={<BetaFirmware />} />
        <Route path="/esp-firmware" element={<EspFirmware />} />
        <Route path="/stm-firmware" element={<StmFirmware />} />
        <Route path="/health" element={<Health />} />
        <Route path="/rollout" element={<Rollout />} />
        <Route path="/technicians" element={<Technicians />} />
        <Route path="/client-access" element={<ClientAccess />} />
        <Route path="/settings" element={<Settings />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function App() {
  return (
    <BrowserRouter basename="/cms">
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
