import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Alert, Anchor, Button, Center, Checkbox, Paper, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { LogoMark } from '../components/Logo';
import { usePublicConfig } from '../App';

const REMEMBERED_EMAIL_KEY = 'hopline.rememberedEmail';

function readRememberedEmail() {
  try {
    return localStorage.getItem(REMEMBERED_EMAIL_KEY) ?? '';
  } catch {
    return '';
  }
}

export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const cfg = usePublicConfig();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const signup = mode === 'signup';
  const [email, setEmail] = useState(() => (signup ? '' : readRememberedEmail()));
  const [password, setPassword] = useState('');
  const [company, setCompany] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const appName = cfg.data?.appName ?? 'Hopline';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(signup ? '/api/auth/signup' : '/api/auth/login', {
        method: 'POST',
        body: signup ? { email, password, company: company || undefined } : { email, password, rememberMe },
      });
      try {
        if (!signup && rememberMe) localStorage.setItem(REMEMBERED_EMAIL_KEY, email.trim());
        else if (!signup) localStorage.removeItem(REMEMBERED_EMAIL_KEY);
      } catch {
        // Storage unavailable; ignore.
      }
      await qc.invalidateQueries({ queryKey: ['me'] });
      navigate('/numbers', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-bg">
      <Center mih="100vh" p="md">
        <Paper w={400} p="xl" radius="lg" shadow="md" withBorder>
          <form method="post" autoComplete="on" onSubmit={submit}>
            <Stack>
              <Stack gap={6} align="center">
                <Link to="/" aria-label="Home">
                  <LogoMark size={44} />
                </Link>
                <Title order={3}>{signup ? `Create your ${appName} account` : `Sign in to ${appName}`}</Title>
                <Text size="sm" c="dimmed" ta="center">
                  Send WhatsApp messages from your own number through a simple API.
                </Text>
              </Stack>
              {error && (
                <Alert color="red" variant="light">
                  {error}
                </Alert>
              )}
              {signup && (
                <TextInput
                  id="company"
                  name="organization"
                  autoComplete="organization"
                  label="Company name"
                  placeholder="Acme Ltd"
                  value={company}
                  onChange={(e) => setCompany(e.currentTarget.value)}
                />
              )}
              <TextInput
                id="email"
                name="email"
                label="Email"
                type="email"
                required
                autoComplete={signup ? 'email' : 'username'}
                value={email}
                onChange={(e) => setEmail(e.currentTarget.value)}
              />
              <PasswordInput
                id="password"
                name="password"
                label="Password"
                required
                autoComplete={signup ? 'new-password' : 'current-password'}
                description={signup ? 'At least 8 characters' : undefined}
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
              />
              {!signup && (
                <Checkbox
                  label="Keep me signed in (30 days)"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.currentTarget.checked)}
                />
              )}
              <Button type="submit" loading={busy} fullWidth>
                {signup ? 'Create account' : 'Sign in'}
              </Button>
              {signup ? (
                <Text size="sm" ta="center">
                  Already have an account?{' '}
                  <Anchor component={Link} to="/login">
                    Sign in
                  </Anchor>
                </Text>
              ) : (
                cfg.data?.signupEnabled !== false && (
                  <Text size="sm" ta="center">
                    New here?{' '}
                    <Anchor component={Link} to="/signup">
                      Create an account
                    </Anchor>
                  </Text>
                )
              )}
              <Text size="xs" ta="center" c="dimmed">
                <Anchor component={Link} to="/" size="xs">
                  ← Back to home
                </Anchor>
              </Text>
            </Stack>
          </form>
        </Paper>
      </Center>
    </div>
  );
}
