import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Center, Loader } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type Me, type PublicConfig } from './api';
import { Layout } from './components/Layout';
import { HomePage } from './pages/HomePage';
import { AuthPage } from './pages/AuthPage';
import { NumbersPage } from './pages/NumbersPage';
import { ApiKeysPage } from './pages/ApiKeysPage';
import { MessagesPage } from './pages/MessagesPage';
import { WebhooksPage } from './pages/WebhooksPage';
import { DocsPage } from './pages/DocsPage';
import { AdminPage } from './pages/AdminPage';

export function usePublicConfig() {
  return useQuery({ queryKey: ['public-config'], queryFn: () => api<PublicConfig>('/api/public-config'), staleTime: Infinity });
}

export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api<Me>('/api/auth/me');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
  });
}

export function App() {
  const me = useMe();
  const cfg = usePublicConfig();

  useEffect(() => {
    if (cfg.data?.appName) document.title = cfg.data.appName;
  }, [cfg.data?.appName]);

  if (me.isLoading) {
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  }

  if (!me.data) {
    return (
      <Routes>
        <Route path="/" element={<HomePage me={null} />} />
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/signup" element={<AuthPage mode="signup" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    );
  }

  const user = me.data;
  return (
    <Routes>
      <Route path="/" element={<HomePage me={user} />} />
      <Route path="/login" element={<Navigate to="/numbers" replace />} />
      <Route path="/signup" element={<Navigate to="/numbers" replace />} />
      <Route
        path="*"
        element={
          <Layout me={user}>
            <Routes>
              <Route path="/numbers" element={<NumbersPage />} />
              <Route path="/api-keys" element={<ApiKeysPage />} />
              <Route path="/messages" element={<MessagesPage />} />
              <Route path="/webhooks" element={<WebhooksPage />} />
              <Route path="/docs" element={<DocsPage />} />
              <Route path="/admin" element={user.role === 'admin' ? <AdminPage me={user} /> : <Navigate to="/numbers" replace />} />
              <Route path="*" element={<Navigate to="/numbers" replace />} />
            </Routes>
          </Layout>
        }
      />
    </Routes>
  );
}
