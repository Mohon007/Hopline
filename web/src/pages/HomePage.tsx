import { Link } from 'react-router-dom';
import {
  Badge,
  Box,
  Button,
  Card,
  Code,
  Container,
  Divider,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import {
  IconArrowRight,
  IconBolt,
  IconCode,
  IconDeviceMobileMessage,
  IconKey,
  IconLock,
  IconQrcode,
  IconShieldLock,
  IconWebhook,
} from '@tabler/icons-react';
import { usePublicConfig } from '../App';
import type { Me } from '../api';
import { Logo } from '../components/Logo';

const FEATURES = [
  {
    icon: IconQrcode,
    title: 'QR Linked Devices',
    body: 'Pair any WhatsApp number in seconds by scanning a QR code. Session keys are AES-256-GCM encrypted in SQL Server so connections survive restarts.',
  },
  {
    icon: IconCode,
    title: 'Simple REST API',
    body: 'Send messages with one POST /v1/messages call, idempotency keys to prevent duplicates, and live delivery status tracking from queued to read.',
  },
  {
    icon: IconWebhook,
    title: 'Signed Webhooks',
    body: 'Receive inbound messages and delivery receipts over HTTPS with HMAC-SHA256 signatures, automatic retries, and built-in SSRF protection.',
  },
  {
    icon: IconLock,
    title: 'Multi-Tenant Security',
    body: 'Every workspace is strictly isolated with revocable 256-bit API keys, per-tenant rate limits, and Admin oversight across all numbers.',
  },
];

const STEPS = [
  {
    num: '01',
    icon: IconDeviceMobileMessage,
    title: 'Create account & scan QR',
    body: 'Sign up, click Connect WhatsApp, and link your device in seconds.',
  },
  {
    num: '02',
    icon: IconKey,
    title: 'Generate an API key',
    body: 'Create a scoped Bearer key and copy your WhatsApp session ID.',
  },
  {
    num: '03',
    icon: IconBolt,
    title: 'Send & receive messages',
    body: 'Call POST /v1/messages from any backend and listen to webhook events.',
  },
];

export function HomePage({ me }: { me: Me | null }) {
  const cfg = usePublicConfig();
  const appName = cfg.data?.appName ?? 'Hopline';
  const signupEnabled = cfg.data?.signupEnabled !== false;
  const baseUrl = cfg.data?.publicUrl ?? (typeof window !== 'undefined' ? window.location.origin : 'https://app.trackseegps.com');

  const curlExample = `curl -X POST ${baseUrl}/v1/messages \\
  -H "Authorization: Bearer hl_live_..." \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-4821" \\
  -d '{
    "sessionId": "<your-session-id>",
    "to": "+8801712345678",
    "text": "Your order #4821 is confirmed!"
  }'`;

  const responseExample = `{
  "id": "9f8c2d10-4b71-4a92-b013-2e8c1f9a0d44",
  "status": "queued",
  "to": "+8801712345678"
}`;

  return (
    <Box className="home-bg" mih="100vh">
      {/* Top Bar */}
      <Box
        component="header"
        style={{
          borderBottom: '1px solid var(--mantine-color-gray-2)',
          background: 'rgba(255, 255, 255, 0.86)',
          backdropFilter: 'blur(10px)',
          position: 'sticky',
          top: 0,
          zIndex: 20,
        }}
      >
        <Container size="lg" h={68}>
          <Group h="100%" justify="space-between">
            <Link to="/" style={{ textDecoration: 'none', color: 'inherit' }}>
              <Logo />
            </Link>
            <Group gap="sm">
              {me ? (
                <>
                  {me.role === 'admin' && (
                    <Button
                      component={Link}
                      to="/admin"
                      variant="light"
                      color="lagoon"
                      leftSection={<IconShieldLock size={16} />}
                    >
                      Admin Console
                    </Button>
                  )}
                  <Button component={Link} to="/numbers" rightSection={<IconArrowRight size={16} />}>
                    Open Dashboard
                  </Button>
                </>
              ) : (
                <>
                  <Button component={Link} to="/login" variant="subtle" color="dark">
                    Sign in
                  </Button>
                  {signupEnabled && (
                    <Button component={Link} to="/signup" rightSection={<IconArrowRight size={16} />}>
                      Get started
                    </Button>
                  )}
                </>
              )}
            </Group>
          </Group>
        </Container>
      </Box>

      {/* Hero */}
      <Container size="lg" py={{ base: 48, md: 80 }}>
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing={{ base: 32, md: 48 }} style={{ alignItems: 'center' }}>
          <Stack gap="lg">
              <Badge variant="light" color="lagoon" size="lg" w="fit-content">
                WhatsApp Messaging Gateway
              </Badge>
              <Title order={1} fz={{ base: 34, sm: 44 }} lh={1.12} style={{ letterSpacing: -0.8 }}>
                Send WhatsApp messages from your own number via a clean REST API.
              </Title>
              <Text size="lg" c="dimmed" lh={1.6}>
                {appName} lets teams link WhatsApp numbers via QR code, send transactional notifications with idempotency,
                and receive delivery updates and replies over signed webhooks.
              </Text>
              <Group gap="sm" pt={4}>
                {me ? (
                  <>
                    <Button component={Link} to="/numbers" size="md" rightSection={<IconArrowRight size={18} />}>
                      Go to Dashboard
                    </Button>
                    {me.role === 'admin' && (
                      <Button
                        component={Link}
                        to="/admin"
                        size="md"
                        variant="outline"
                        leftSection={<IconShieldLock size={18} />}
                      >
                        Admin Console
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    {signupEnabled && (
                      <Button component={Link} to="/signup" size="md" rightSection={<IconArrowRight size={18} />}>
                        Create account
                      </Button>
                    )}
                    <Button component={Link} to="/login" size="md" variant="outline">
                      Sign in
                    </Button>
                  </>
                )}
              </Group>
              <Text size="xs" c="dimmed">
                Encrypted SQL session store · Idempotent sends · HMAC-SHA256 webhooks
              </Text>
            </Stack>

          <Paper radius="lg" p="lg" withBorder shadow="md" bg="white">
              <Stack gap="sm">
                <Group justify="space-between">
                  <Group gap={8}>
                    <Badge color="teal" variant="light">
                      POST
                    </Badge>
                    <Text size="sm" fw={600} className="mono">
                      /v1/messages
                    </Text>
                  </Group>
                  <Badge color="lagoon" variant="dot">
                    202 Accepted
                  </Badge>
                </Group>
                <Code block fz="xs" p="md" style={{ borderRadius: 10, overflowX: 'auto' }}>
                  {curlExample}
                </Code>
                <Divider label="Response" labelPosition="left" />
                <Code block fz="xs" p="sm" style={{ borderRadius: 10, overflowX: 'auto' }}>
                  {responseExample}
                </Code>
              </Stack>
            </Paper>
        </SimpleGrid>
      </Container>

      {/* Features */}
      <Container size="lg" pb={64}>
        <Stack gap="xl">
          <Stack gap={6} maw={640}>
            <Title order={2}>Built for reliable backend messaging</Title>
            <Text c="dimmed">
              Everything you need to connect numbers, integrate with your services, and monitor every message delivery.
            </Text>
          </Stack>
          <SimpleGrid cols={{ base: 1, sm: 2, md: 4 }} spacing="lg">
            {FEATURES.map((f) => (
              <Card key={f.title} padding="lg" radius="md" withBorder bg="white">
                <Stack gap="sm">
                  <ThemeIcon size={40} radius="md" variant="light" color="lagoon">
                    <f.icon size={22} />
                  </ThemeIcon>
                  <Text fw={600}>{f.title}</Text>
                  <Text size="sm" c="dimmed" lh={1.55}>
                    {f.body}
                  </Text>
                </Stack>
              </Card>
            ))}
          </SimpleGrid>
        </Stack>
      </Container>

      {/* How it works */}
      <Container size="lg" pb={72}>
        <Paper radius="lg" p={{ base: 'lg', md: 'xl' }} withBorder bg="white">
          <Stack gap="lg">
            <Title order={3}>Up and running in 3 steps</Title>
            <SimpleGrid cols={{ base: 1, md: 3 }} spacing="lg">
              {STEPS.map((s) => (
                <Group key={s.num} align="flex-start" wrap="nowrap" gap="md">
                  <ThemeIcon size={38} radius="xl" color="lagoon" variant="filled">
                    <s.icon size={18} />
                  </ThemeIcon>
                  <Stack gap={4}>
                    <Text size="xs" fw={700} c="lagoon">
                      STEP {s.num}
                    </Text>
                    <Text fw={600} size="sm">
                      {s.title}
                    </Text>
                    <Text size="sm" c="dimmed">
                      {s.body}
                    </Text>
                  </Stack>
                </Group>
              ))}
            </SimpleGrid>
          </Stack>
        </Paper>
      </Container>

      {/* Footer */}
      <Box component="footer" py="lg" style={{ borderTop: '1px solid var(--mantine-color-gray-2)', background: 'white' }}>
        <Container size="lg">
          <Group justify="space-between">
            <Text size="sm" c="dimmed">
              {appName} — Multi-tenant WhatsApp Messaging Gateway
            </Text>
            <Group gap="md">
              {me ? (
                <Text component={Link} to="/docs" size="sm" c="lagoon" fw={500} style={{ textDecoration: 'none' }}>
                  API Documentation
                </Text>
              ) : (
                <Text component={Link} to="/login" size="sm" c="lagoon" fw={500} style={{ textDecoration: 'none' }}>
                  Sign in
                </Text>
              )}
            </Group>
          </Group>
        </Container>
      </Box>
    </Box>
  );
}
