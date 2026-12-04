import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ActionIcon,
  Alert,
  Anchor,
  Button,
  Card,
  CopyButton,
  Group,
  Loader,
  Menu,
  Modal,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconCheck, IconCopy, IconDeviceMobile, IconDots, IconPlugConnected, IconPlus, IconQrcode, IconSend, IconTrash, IconUnlink } from '@tabler/icons-react';
import QRCode from 'qrcode';
import { api, fmtDate, type Message, type WaSession } from '../api';
import { MessageBadge, SessionBadge } from '../components/StatusBadge';

const NEEDS_QR = new Set(['new', 'qr_timeout', 'logged_out', 'stopped', 'failed']);

export function NumbersPage() {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('My number');
  const [pairing, setPairing] = useState<string | null>(null);
  const [testing, setTesting] = useState<WaSession | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'disconnect' | 'delete'; session: WaSession } | null>(null);

  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api<{ data: WaSession[] }>('/api/wa-sessions').then((r) => r.data),
    refetchInterval: 5000,
  });

  const create = useMutation({
    mutationFn: () => api<WaSession>('/api/wa-sessions', { method: 'POST', body: { name } }),
    onSuccess: (s) => {
      setCreating(false);
      qc.invalidateQueries({ queryKey: ['sessions'] });
      setPairing(s.id);
    },
    onError: (e) => notifications.show({ color: 'red', message: (e as Error).message }),
  });

  const act = useMutation({
    mutationFn: ({ kind, id }: { kind: 'disconnect' | 'delete'; id: string }) =>
      kind === 'delete' ? api(`/api/wa-sessions/${id}`, { method: 'DELETE' }) : api(`/api/wa-sessions/${id}/disconnect`, { method: 'POST' }),
    onSuccess: (_d, v) => {
      setConfirm(null);
      qc.invalidateQueries({ queryKey: ['sessions'] });
      notifications.show({ message: v.kind === 'delete' ? 'Number removed' : 'Disconnecting…' });
    },
    onError: (e) => notifications.show({ color: 'red', message: (e as Error).message }),
  });

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Connected numbers</Title>
          <Text c="dimmed" size="sm">
            Link a WhatsApp number by scanning a QR code. Messages you send through the API come from that number.
          </Text>
        </div>
        <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
          Connect WhatsApp
        </Button>
      </Group>

      {sessions.isLoading && <Loader />}
      {sessions.data?.length === 0 && (
        <Card withBorder padding="xl" radius="lg">
          <Stack align="center" gap="xs">
            <ThemeIcon size={48} radius="xl" variant="light">
              <IconDeviceMobile />
            </ThemeIcon>
            <Text fw={600}>No numbers yet</Text>
            <Text size="sm" c="dimmed">
              Click “Connect WhatsApp” and scan the QR code with your phone.
            </Text>
          </Stack>
        </Card>
      )}

      <SimpleGrid cols={{ base: 1, md: 2, xl: 3 }}>
        {sessions.data?.map((s) => (
          <Card key={s.id} withBorder radius="lg" padding="lg">
            <Group justify="space-between" mb="xs" wrap="nowrap">
              <Group gap="sm" wrap="nowrap">
                <ThemeIcon size={40} radius="xl" variant="light" color={s.status === 'connected' ? 'teal' : 'gray'}>
                  <IconDeviceMobile size={20} />
                </ThemeIcon>
                <div>
                  <Text fw={600}>{s.name}</Text>
                  <Text size="sm" c="dimmed">
                    {s.phoneNumber ?? 'No number linked'}
                    {s.displayName ? ` · ${s.displayName}` : ''}
                  </Text>
                </div>
              </Group>
              <Menu position="bottom-end" withinPortal>
                <Menu.Target>
                  <ActionIcon variant="subtle" color="gray" aria-label="More actions">
                    <IconDots size={18} />
                  </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item
                    leftSection={<IconUnlink size={16} />}
                    disabled={s.busy || NEEDS_QR.has(s.status)}
                    onClick={() => setConfirm({ kind: 'disconnect', session: s })}
                  >
                    Disconnect (unlink device)
                  </Menu.Item>
                  <Menu.Item color="red" leftSection={<IconTrash size={16} />} onClick={() => setConfirm({ kind: 'delete', session: s })}>
                    Remove
                  </Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </Group>

            <Group gap="xs" mb="sm">
              <SessionBadge status={s.status} />
              {s.busy && <Loader size="xs" />}
            </Group>
            {s.lastError && (
              <Text size="xs" c={s.status === 'logged_out' || s.status === 'failed' ? 'red' : 'dimmed'} mb="sm">
                {s.lastError}
              </Text>
            )}

            <Group gap={6} mb="md" wrap="nowrap">
              <Text size="xs" c="dimmed">
                Session ID
              </Text>
              <Text size="xs" className="mono" truncate>
                {s.id}
              </Text>
              <CopyButton value={s.id}>
                {({ copied, copy }) => (
                  <Tooltip label={copied ? 'Copied' : 'Copy session ID'}>
                    <ActionIcon size="sm" variant="subtle" onClick={copy}>
                      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                    </ActionIcon>
                  </Tooltip>
                )}
              </CopyButton>
            </Group>

            <Group justify="space-between">
              <Text size="xs" c="dimmed">
                {s.connectedAt ? `Connected ${fmtDate(s.connectedAt)}` : `Added ${fmtDate(s.createdAt)}`}
              </Text>
              {s.status === 'connected' ? (
                <Button size="xs" variant="light" color="teal" leftSection={<IconSend size={14} />} disabled={s.busy} onClick={() => setTesting(s)}>
                  Send test
                </Button>
              ) : (
                (NEEDS_QR.has(s.status) || s.status === 'qr') && (
                  <Button size="xs" variant="light" leftSection={<IconQrcode size={14} />} disabled={s.busy} onClick={() => setPairing(s.id)}>
                    {s.status === 'logged_out' ? 'Scan QR again' : s.status === 'qr' ? 'Show QR' : 'Connect'}
                  </Button>
                )
              )}
            </Group>
          </Card>
        ))}
      </SimpleGrid>

      <Modal opened={creating} onClose={() => setCreating(false)} title="Connect a WhatsApp number" centered>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Stack>
            <TextInput label="Name" description="Only for you, e.g. “Support line”" value={name} onChange={(e) => setName(e.currentTarget.value)} required maxLength={100} />
            <Button type="submit" loading={create.isPending} leftSection={<IconQrcode size={16} />}>
              Continue to QR code
            </Button>
          </Stack>
        </form>
      </Modal>

      {pairing && (
        <PairingModal
          sessionId={pairing}
          onClose={() => {
            setPairing(null);
            qc.invalidateQueries({ queryKey: ['sessions'] });
          }}
        />
      )}

      {testing && <TestMessageModal session={testing} onClose={() => setTesting(null)} />}

      <Modal opened={!!confirm} onClose={() => setConfirm(null)} title={confirm?.kind === 'delete' ? 'Remove number?' : 'Disconnect number?'} centered>
        <Stack>
          <Text size="sm">
            {confirm?.kind === 'delete'
              ? 'The device is unlinked from WhatsApp and the number is removed from your account. Message history is kept.'
              : 'The linked device is removed from WhatsApp. You will need to scan a QR code to connect again.'}
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button color="red" loading={act.isPending} onClick={() => confirm && act.mutate({ kind: confirm.kind, id: confirm.session.id })}>
              {confirm?.kind === 'delete' ? 'Remove' : 'Disconnect'}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

/**
 * Starts pairing and shows the live QR code. The worker rotates the QR roughly every 20s;
 * if all codes expire while this dialog is open, a new pairing round is started automatically.
 */
function PairingModal({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const [img, setImg] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const autoRefreshes = useRef(0);
  const started = useRef(false);

  const start = async () => {
    setStartError(null);
    try {
      await api(`/api/wa-sessions/${sessionId}/connect`, { method: 'POST' });
    } catch (err) {
      setStartError((err as Error).message);
    }
  };

  const session = useQuery({
    queryKey: ['session', sessionId],
    queryFn: () => api<WaSession>(`/api/wa-sessions/${sessionId}`),
    refetchInterval: (q) => (q.state.data?.status === 'connected' ? false : 2000),
  });
  const s = session.data;

  useEffect(() => {
    if (!s || started.current) return;
    started.current = true;
    if (s.status !== 'connected' && s.status !== 'qr') void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s]);

  useEffect(() => {
    if (s?.status === 'qr_timeout' && autoRefreshes.current < 3) {
      autoRefreshes.current++;
      void start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s?.status]);

  useEffect(() => {
    if (s?.status === 'qr' && s.qr) {
      QRCode.toDataURL(s.qr, { width: 272, margin: 1, errorCorrectionLevel: 'L' }).then(setImg, () => setImg(null));
    } else {
      setImg(null);
    }
  }, [s?.status, s?.qr]);

  useEffect(() => {
    if (s?.status === 'connected') {
      const t = setTimeout(onClose, 2500);
      return () => clearTimeout(t);
    }
  }, [s?.status, onClose]);

  const secondsLeft = s?.qrExpiresAt ? Math.max(0, Math.round((new Date(s.qrExpiresAt).getTime() - Date.now()) / 1000)) : null;

  return (
    <Modal opened onClose={onClose} title="Link your WhatsApp" centered size="md">
      <Stack align="center" gap="md">
        {startError && (
          <Alert color="red" variant="light" w="100%">
            {startError}
          </Alert>
        )}
        {s?.status === 'connected' ? (
          <Stack align="center" gap="xs" py="lg">
            <ThemeIcon size={64} radius="xl" color="teal">
              <IconPlugConnected size={34} />
            </ThemeIcon>
            <Text fw={700} size="lg">
              Connected
            </Text>
            <Text c="dimmed" size="sm">
              {s.phoneNumber} {s.displayName ? `· ${s.displayName}` : ''}
            </Text>
          </Stack>
        ) : img ? (
          <>
            <div className="qr-frame">
              <img src={img} width={272} height={272} alt="WhatsApp pairing QR code" />
            </div>
            <Text size="xs" c="dimmed">
              {secondsLeft !== null ? `This code refreshes automatically (${secondsLeft}s)` : 'This code refreshes automatically'}
            </Text>
          </>
        ) : s?.status === 'qr_timeout' && autoRefreshes.current >= 3 ? (
          <Stack align="center" py="lg">
            <Text size="sm">The QR code expired.</Text>
            <Button
              onClick={() => {
                autoRefreshes.current = 0;
                void start();
              }}
            >
              Generate a new QR code
            </Button>
          </Stack>
        ) : s?.status === 'failed' || s?.status === 'logged_out' ? (
          <Stack align="center" py="lg">
            <Text size="sm" c="red" ta="center">
              {s.lastError ?? 'Connection failed.'}
            </Text>
            <Button onClick={() => void start()}>Try again</Button>
          </Stack>
        ) : (
          <Stack align="center" py="xl" gap="xs">
            <Loader />
            <Text size="sm" c="dimmed">
              {s?.status === 'reconnecting' ? 'Reconnecting…' : 'Preparing a QR code…'}
            </Text>
          </Stack>
        )}

        {s?.status !== 'connected' && (
          <Card withBorder w="100%" radius="md" padding="md">
            <Text size="sm" fw={600} mb={4}>
              On your phone
            </Text>
            <Text size="sm" c="dimmed">
              1. Open WhatsApp → <b>Settings</b> (or ⋮ menu) → <b>Linked devices</b>
              <br />
              2. Tap <b>Link a device</b> and point the camera at this code
            </Text>
          </Card>
        )}
      </Stack>
    </Modal>
  );
}

const TERMINAL_STATUSES = new Set(['delivered', 'read', 'failed', 'unknown']);

function TestMessageModal({ session, onClose }: { session: WaSession; onClose: () => void }) {
  const qc = useQueryClient();
  const [to, setTo] = useState('');
  const [text, setText] = useState('Hello from Hopline! Test message.');
  const [sentId, setSentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: () =>
      api<Message>(`/api/wa-sessions/${session.id}/test-message`, {
        method: 'POST',
        body: { to, text },
      }),
    onSuccess: (msg) => {
      setError(null);
      setSentId(msg.id);
      qc.invalidateQueries({ queryKey: ['messages'] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const live = useQuery({
    queryKey: ['test-message', sentId],
    queryFn: () => api<Message>(`/api/messages/${sentId}`),
    enabled: !!sentId,
    refetchInterval: (q) => (q.state.data && TERMINAL_STATUSES.has(q.state.data.status) ? false : 1500),
  });

  const m = live.data;

  return (
    <Modal opened onClose={onClose} title={`Send test message · ${session.name}`} centered size="md">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send.mutate();
        }}
      >
        <Stack>
          <Text size="xs" c="dimmed">
            Sending from <span className="mono">{session.phoneNumber}</span>
          </Text>
          {error && (
            <Alert color="red" variant="light">
              {error}
            </Alert>
          )}
          <TextInput
            label="Recipient WhatsApp number"
            description="International format with country code, e.g. +8801712345678"
            placeholder="+8801712345678"
            required
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
          />
          <Textarea
            label="Message"
            required
            minRows={3}
            maxLength={4096}
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
          />
          {sentId && (
            <Card withBorder radius="md" padding="sm">
              <Stack gap={6}>
                <Group justify="space-between">
                  <Text size="xs" fw={600}>
                    Live delivery status
                  </Text>
                  <Group gap={6}>
                    {m ? <MessageBadge status={m.status} error={m.error} /> : <Loader size="xs" />}
                    {m && !TERMINAL_STATUSES.has(m.status) && <Loader size="xs" />}
                  </Group>
                </Group>
                {m?.error && (
                  <Text size="xs" c="red">
                    {m.error}
                  </Text>
                )}
                <Group justify="space-between">
                  <Text size="xs" c="dimmed" className="mono" truncate>
                    ID: {sentId}
                  </Text>
                  <Anchor component={Link} to="/messages" size="xs" onClick={onClose}>
                    Open Message logs →
                  </Anchor>
                </Group>
              </Stack>
            </Card>
          )}
          <Group justify="flex-end" mt="xs">
            <Button variant="default" onClick={onClose}>
              Close
            </Button>
            <Button type="submit" loading={send.isPending} leftSection={<IconSend size={16} />}>
              {sentId ? 'Send again' : 'Send message'}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
