import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './app.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { createTheme, MantineProvider, type MantineColorsTuple } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';

const lagoon: MantineColorsTuple = [
  '#e3fbfb',
  '#d2f2f3',
  '#a8e3e5',
  '#7ad3d7',
  '#55c6cb',
  '#3dbdc3',
  '#2db9c0',
  '#1aa2a9',
  '#079097',
  '#0b6e75',
];

const theme = createTheme({
  primaryColor: 'lagoon',
  colors: { lagoon },
  primaryShade: { light: 8, dark: 6 },
  defaultRadius: 'md',
  fontFamily: 'Inter, "Segoe UI", system-ui, -apple-system, sans-serif',
  headings: { fontFamily: 'Inter, "Segoe UI", system-ui, sans-serif', fontWeight: '650' },
});

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 2000 } },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="light">
      <Notifications position="top-right" />
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </MantineProvider>
  </React.StrictMode>,
);
