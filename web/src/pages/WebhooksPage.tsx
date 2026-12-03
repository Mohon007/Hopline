import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Code,
  Collapse,
  CopyButton,
  Group,
  Modal,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconAlertTriangle, IconCheck, IconCopy, IconPlus, IconSend, IconTrash } from '@tabler/icons-react';
import { api, fmtDate, type Delivery, type Webhook } from '../api';

const EVENT_LABELS: Record<string, string> = {
  'message.received': 'Incoming messages',
  'message.status': 'Delivery updates (sent, delivered, read, failed)',
};

export function WebhooksPage() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState('https://');
  const [events, setEvents] = useState<string[]>(Object.keys(EVENT_LABELS));
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api<{ data: Webhook[] }>('/api/webhooks').then((r) => r.data) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['webhooks'] });

  const create = useMutation({
    mutationFn: () => api<Webhook & { secret: string }>('/api/webhooks', { method: 'POST', body: { url, events } }),
    onSuccess: (w) => {
      setAdding(false);
      setSecret(w.secret);
      setUrl('https://');
      refresh();
    },
    onError: (e) => setError((e as Error).message),
  });

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Webhooks</Title>
          <Text c="dimmed" size="sm">
            We POST signed JSON to your HTTPS endpoint for incoming messages and delivery updates, retrying temporary failures.
          </Text>
        </div>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={() => {
            setError(null);
            setAdding(true);
          }}
        >
          Add endpoint
        </Button>
      </Group>

      {hooks.data?.length === 0 && (
        <Card withBorder radius="lg" padding="xl">
          <Text c="dimmed" ta="center">
            No webhook endpoints yet.
          </Text>
        </Card>
      )}
      {hooks.data?.map((h) => <WebhookCard key={h.id} hook={h} onChanged={refresh} onSecret={setSecret} />)}

      <Modal opened={adding} onClose={() => setAdding(false)} title="Add webhook endpoint" centered size="lg">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            create.mutate();
          }}
        >
          <Stack>
            {error && (
              <Alert color="red" variant="light">
                {error}
              </Alert>
            )}
            <TextInput
              label="Endpoint URL"
              description="Must be a public https:// URL. Private, loopback and internal addresses are refused."
              value={url}
              onChange={(e) => setUrl(e.currentTarget.value)}
              required
            />
            <Checkbox.Group label="Events" value={events} onChange={setEvents}>
              <Stack gap={6} mt={6}>
                {Object.entries(EVENT_LABELS).map(([v, l]) => (
                  <Checkbox key={v} value={v} label={`${v} — ${l}`} />
                ))}
              </Stack>
            </Checkbox.Group>
            <Button type="submit" loading={create.isPending} disabled={!events.length}>
              Add endpoint
            </Button>
          </Stack>
        </form>
      </Modal>

      <Modal opened={!!secret} onClose={() => setSecret(null)} title="Signing secret" centered size="lg" closeOnClickOutside={false}>
        <Stack>
          <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />}>
            Shown only once. Use it to verify the <Code>Hopline-Signature</Code> header (see API docs).
          </Alert>
          <Group wrap="nowrap" gap="xs">
            <Code block style={{ flex: 1, wordBreak: 'break-all' }}>
              {secret}
            </Code>
            <CopyButton value={secret ?? ''}>
              {({ copied, copy }) => (
                <Button onClick={copy} leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />}>
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              )}
            </CopyButton>
          </Group>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setSecret(null)}>
              Done
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

function WebhookCard({ hook, onChanged, onSecret }: { hook: Webhook; onChanged: () => void; onSecret: (s: string) => void }) {
  const [showLog, setShowLog] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deliveries = useQuery({
    queryKey: ['deliveries', hook.id],
    queryFn: () => api<{ data: Delivery[] }>(`/api/webhooks/${hook.id}/deliveries`).then((r) => r.data),
    enabled: showLog,
    refetchInterval: showLog ? 4000 : false,
  });

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api(`/api/webhooks/${hook.id}`, { method: 'PATCH', body: { enabled } }),
    onSuccess: onChanged,
  });
  const test = useMutation({
    mutationFn: () => api(`/api/webhooks/${hook.id}/test`, { method: 'POST' }),
    onSuccess: () => {
      notifications.show({ message: 'Test event queued' });
      setShowLog(true);
    },
    onError: (e) => notifications.show({ color: 'red', message: (e as Error).message }),
  });
  const rotate = useMutation({
    mutationFn: () => api<{ secret: string }>(`/api/webhooks/${hook.id}/rotate-secret`, { method: 'POST' }),
    onSuccess: (r) => onSecret(r.secret),
  });
  const remove = useMutation({
    mutationFn: () => api(`/api/webhooks/${hook.id}`, { method: 'DELETE' }),
    onSuccess: onChanged,
  });

  return (
    <Card withBorder radius="lg" padding="lg">
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <Stack gap={6} style={{ minWidth: 0 }}>
          <Text fw={600} className="mono" style={{ wordBreak: 'break-all' }}>
            {hook.url}
          </Text>
          <Group gap={6}>
            {hook.events.map((e) => (
              <Badge key={e} variant="light">
                {e}
              </Badge>
            ))}
          </Group>
          <Text size="xs" c="dimmed">
            Added {fmtDate(hook.createdAt)}
          </Text>
        </Stack>
        <Switch checked={hook.enabled} onChange={(e) => toggle.mutate(e.currentTarget.checked)} label={hook.enabled ? 'Enabled' : 'Disabled'} />
      </Group>
      <Group mt="md" gap="xs">
        <Button size="xs" variant="light" leftSection={<IconSend size={14} />} onClick={() => test.mutate()} loading={test.isPending} disabled={!hook.enabled}>
          Send test event
        </Button>
        <Button size="xs" variant="default" onClick={() => setShowLog((v) => !v)}>
          {showLog ? 'Hide deliveries' : 'Recent deliveries'}
        </Button>
        <Button size="xs" variant="default" onClick={() => rotate.mutate()} loading={rotate.isPending}>
          Rotate secret
        </Button>
        <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={() => setConfirmDelete(true)}>
          Delete
        </Button>
      </Group>
      <Collapse expanded={showLog}>
        <Table mt="md" verticalSpacing={6} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Time</Table.Th>
              <Table.Th>Event</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Attempts</Table.Th>
              <Table.Th>Last result</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {deliveries.data?.map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>{fmtDate(d.createdAt)}</Table.Td>
                <Table.Td>{d.eventType}</Table.Td>
                <Table.Td>
                  <Badge variant="light" color={d.status === 'succeeded' ? 'teal' : d.status === 'failed' ? 'red' : 'gray'}>
                    {d.status}
                  </Badge>
                </Table.Td>
                <Table.Td>{d.attempts}</Table.Td>
                <Table.Td>{d.lastError ?? (d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : '—')}</Table.Td>
              </Table.Tr>
            ))}
            {deliveries.data?.length === 0 && (
              <Table.Tr>
                <Table.Td colSpan={5}>
                  <Text c="dimmed" size="sm">
                    No deliveries yet.
                  </Text>
                </Table.Td>
              </Table.Tr>
            )}
          </Table.Tbody>
        </Table>
      </Collapse>
      <Modal opened={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete endpoint?" centered>
        <Group justify="flex-end">
          <Button variant="default" onClick={() => setConfirmDelete(false)}>
            Cancel
          </Button>
          <Button color="red" loading={remove.isPending} onClick={() => remove.mutate()}>
            Delete
          </Button>
        </Group>
      </Modal>
    </Card>
  );
}
