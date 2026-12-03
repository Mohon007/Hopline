import { useState } from 'react';
import { Alert, Badge, Button, Card, Code, CopyButton, Group, Modal, Stack, Table, Text, TextInput, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconAlertTriangle, IconCheck, IconCopy, IconKey, IconPlus } from '@tabler/icons-react';
import { api, fmtDate, type ApiKey } from '../api';

export function ApiKeysPage() {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('Production backend');
  const [created, setCreated] = useState<{ key: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);

  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => api<{ data: ApiKey[] }>('/api/api-keys').then((r) => r.data) });

  const create = useMutation({
    mutationFn: () => api<{ key: string; name: string }>('/api/api-keys', { method: 'POST', body: { name } }),
    onSuccess: (k) => {
      setCreating(false);
      setCreated({ key: k.key, name: k.name });
      qc.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (e) => notifications.show({ color: 'red', message: (e as Error).message }),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api(`/api/api-keys/${id}/revoke`, { method: 'POST' }),
    onSuccess: () => {
      setRevoking(null);
      qc.invalidateQueries({ queryKey: ['api-keys'] });
      notifications.show({ message: 'Key revoked. Requests using it now fail with 401.' });
    },
  });

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>API keys</Title>
          <Text c="dimmed" size="sm">
            Use a key from your own server as <Code>Authorization: Bearer &lt;key&gt;</Code>. Never put it in a browser or mobile app.
          </Text>
        </div>
        <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
          Create key
        </Button>
      </Group>

      <Card withBorder radius="lg" padding={0}>
        <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Key</Table.Th>
              <Table.Th>Created</Table.Th>
              <Table.Th>Last used</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {keys.data?.map((k) => (
              <Table.Tr key={k.id}>
                <Table.Td fw={500}>{k.name}</Table.Td>
                <Table.Td className="mono">{k.prefix}…</Table.Td>
                <Table.Td>{fmtDate(k.createdAt)}</Table.Td>
                <Table.Td>{fmtDate(k.lastUsedAt)}</Table.Td>
                <Table.Td>{k.revokedAt ? <Badge color="gray">Revoked</Badge> : <Badge color="teal" variant="light">Active</Badge>}</Table.Td>
                <Table.Td ta="right">
                  {!k.revokedAt && (
                    <Button size="xs" variant="subtle" color="red" onClick={() => setRevoking(k)}>
                      Revoke
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
            {keys.data?.length === 0 && (
              <Table.Tr>
                <Table.Td colSpan={6}>
                  <Text c="dimmed" ta="center" py="lg">
                    No API keys yet.
                  </Text>
                </Table.Td>
              </Table.Tr>
            )}
          </Table.Tbody>
        </Table>
      </Card>

      <Modal opened={creating} onClose={() => setCreating(false)} title="Create API key" centered>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Stack>
            <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} required maxLength={100} />
            <Button type="submit" loading={create.isPending} leftSection={<IconKey size={16} />}>
              Create
            </Button>
          </Stack>
        </form>
      </Modal>

      <Modal opened={!!created} onClose={() => setCreated(null)} title="Copy your new API key" centered size="lg" closeOnClickOutside={false}>
        <Stack>
          <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />}>
            This is the only time the key is shown. Store it in your server’s environment or secret manager.
          </Alert>
          <Group wrap="nowrap" gap="xs">
            <Code block style={{ flex: 1, wordBreak: 'break-all' }}>
              {created?.key}
            </Code>
            <CopyButton value={created?.key ?? ''}>
              {({ copied, copy }) => (
                <Button onClick={copy} color={copied ? 'teal' : undefined} leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />}>
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              )}
            </CopyButton>
          </Group>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setCreated(null)}>
              I have stored it
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={!!revoking} onClose={() => setRevoking(null)} title="Revoke key?" centered>
        <Stack>
          <Text size="sm">
            Requests using <b>{revoking?.name}</b> will be rejected immediately. This cannot be undone.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRevoking(null)}>
              Cancel
            </Button>
            <Button color="red" loading={revoke.isPending} onClick={() => revoking && revoke.mutate(revoking.id)}>
              Revoke
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
