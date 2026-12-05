import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  CopyButton,
  Drawer,
  Group,
  Loader,
  Modal,
  PasswordInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import {
  IconBan,
  IconCheck,
  IconCopy,
  IconDeviceMobile,
  IconDeviceMobileMessage,
  IconEye,
  IconKey,
  IconMessages,
  IconPlugConnectedX,
  IconPlus,
  IconSend,
  IconShieldCheck,
  IconShieldOff,
  IconUserCheck,
  IconUsers,
  IconWebhook,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  fmtDate,
  type AdminOverview,
  type AdminSessionRow,
  type AdminUserRow,
  type AdminUserWorkspace,
  type Me,
  type Message,
} from '../api';
import { MessageBadge, SessionBadge } from '../components/StatusBadge';

type TestTarget = {
  id: string;
  name: string;
  phoneNumber: string | null;
  tenantName: string;
};

const TERMINAL_STATUSES = new Set(['delivered', 'read', 'failed', 'unknown']);

function fmtPhone(p: string | null | undefined) {
  if (!p) return '—';
  return p.startsWith('+') ? p : `+${p}`;
}

function StatCard({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <Card withBorder radius="md" p="md" bg="white">
      <Text size="xs" tt="uppercase" fw={700} c="dimmed">
        {label}
      </Text>
      <Text fz={28} fw={700} mt={4}>
        {value}
      </Text>
      {hint && (
        <Text size="xs" c="dimmed" mt={2}>
          {hint}
        </Text>
      )}
    </Card>
  );
}

export function AdminPage({ me }: { me: Me }) {
  const qc = useQueryClient();
  const [modalOpen, { open, close }] = useDisclosure(false);
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [testTarget, setTestTarget] = useState<TestTarget | null>(null);

  const overview = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => api<AdminOverview>('/api/admin/overview'),
    refetchInterval: 5000,
  });
  const users = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => api<{ data: AdminUserRow[] }>('/api/admin/users'),
    refetchInterval: 5000,
  });
  const sessions = useQuery({
    queryKey: ['admin-sessions'],
    queryFn: () => api<{ data: AdminSessionRow[] }>('/api/admin/sessions'),
    refetchInterval: 5000,
  });

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['admin-overview'] });
    qc.invalidateQueries({ queryKey: ['admin-users'] });
    qc.invalidateQueries({ queryKey: ['admin-sessions'] });
    if (selectedUserId) {
      qc.invalidateQueries({ queryKey: ['admin-workspace', selectedUserId] });
    }
  };

  const createUser = useMutation({
    mutationFn: () =>
      api('/api/admin/users', {
        method: 'POST',
        body: { email, password, company: company || undefined, role },
      }),
    onSuccess: () => {
      notifications.show({ color: 'teal', message: `Created account for ${email}` });
      setEmail('');
      setCompany('');
      setPassword('');
      setRole('user');
      close();
      refreshAll();
    },
    onError: (err) => notifications.show({ color: 'red', message: (err as Error).message }),
  });

  const patchUser = useMutation({
    mutationFn: (vars: { id: string; role?: 'user' | 'admin'; disabled?: boolean }) =>
      api(`/api/admin/users/${vars.id}`, {
        method: 'PATCH',
        body: { role: vars.role, disabled: vars.disabled },
      }),
    onSuccess: () => {
      notifications.show({ color: 'teal', message: 'User updated' });
      refreshAll();
    },
    onError: (err) => notifications.show({ color: 'red', message: (err as Error).message }),
  });

  const disconnectSession = useMutation({
    mutationFn: (id: string) => api(`/api/admin/sessions/${id}/disconnect`, { method: 'POST' }),
    onSuccess: () => {
      notifications.show({ color: 'teal', message: 'Disconnect requested' });
      refreshAll();
    },
    onError: (err) => notifications.show({ color: 'red', message: (err as Error).message }),
  });

  const openTenantByTenantId = (tenantId: string) => {
    const match = users.data?.data.find((u) => u.tenantId === tenantId);
    if (match) setSelectedUserId(match.id);
  };

  const ov = overview.data;

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-end">
        <div>
          <Title order={2}>Admin Console</Title>
          <Text size="sm" c="dimmed">
            Click any user to inspect their numbers, live status, messages, API keys, and send test messages.
          </Text>
        </div>
        <Button leftSection={<IconPlus size={16} />} onClick={open}>
          Create user
        </Button>
      </Group>

      <SimpleGrid cols={{ base: 2, md: 4 }} spacing="md">
        <StatCard label="Users / Tenants" value={ov?.users ?? '—'} hint={ov ? `${ov.admins} admin${ov.admins === 1 ? '' : 's'}` : undefined} />
        <StatCard
          label="Connected Numbers"
          value={ov ? `${ov.sessionsConnected} / ${ov.sessionsTotal}` : '—'}
          hint="Active WhatsApp sessions"
        />
        <StatCard
          label="Messages"
          value={ov?.messagesTotal ?? '—'}
          hint={ov ? `${ov.messages24h} in last 24h` : undefined}
        />
        <StatCard
          label="API Keys & Webhooks"
          value={ov ? `${ov.activeApiKeys} / ${ov.webhooks}` : '—'}
          hint="Active keys / webhooks"
        />
      </SimpleGrid>

      <Tabs defaultValue="users">
        <Tabs.List mb="md">
          <Tabs.Tab value="users" leftSection={<IconUsers size={16} />}>
            Users & Tenants ({users.data?.data.length ?? 0})
          </Tabs.Tab>
          <Tabs.Tab value="sessions" leftSection={<IconDeviceMobileMessage size={16} />}>
            All WhatsApp Numbers ({sessions.data?.data.length ?? 0})
          </Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="users">
          <Card withBorder radius="md" p={0} bg="white" style={{ overflowX: 'auto' }}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Tenant</Table.Th>
                  <Table.Th>Email</Table.Th>
                  <Table.Th>Role</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Numbers</Table.Th>
                  <Table.Th>Messages</Table.Th>
                  <Table.Th>API Keys</Table.Th>
                  <Table.Th>Created</Table.Th>
                  <Table.Th ta="right">Actions</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(users.data?.data ?? []).map((u) => {
                  const isSelf = u.id === me.id;
                  const isDisabled = !!u.disabledAt;
                  return (
                    <Table.Tr
                      key={u.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setSelectedUserId(u.id)}
                    >
                      <Table.Td fw={600}>{u.tenantName}</Table.Td>
                      <Table.Td>
                        <Group gap={6}>
                          <Text size="sm">{u.email}</Text>
                          {isSelf && (
                            <Badge size="xs" variant="outline" color="gray">
                              you
                            </Badge>
                          )}
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        <Badge color={u.role === 'admin' ? 'lagoon' : 'gray'} variant="light">
                          {u.role}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Badge color={isDisabled ? 'red' : 'teal'} variant="light">
                          {isDisabled ? 'Disabled' : 'Active'}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Badge
                          variant="light"
                          color={u.connectedSessionCount > 0 ? 'teal' : 'gray'}
                        >
                          {u.connectedSessionCount} / {u.sessionCount}
                        </Badge>
                      </Table.Td>
                      <Table.Td>{u.messageCount}</Table.Td>
                      <Table.Td>{u.apiKeyCount}</Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {fmtDate(u.createdAt)}
                        </Text>
                      </Table.Td>
                      <Table.Td onClick={(e) => e.stopPropagation()}>
                        <Group gap={6} justify="flex-end" wrap="nowrap">
                          <Tooltip label="Inspect numbers, messages & send test">
                            <ActionIcon
                              variant="subtle"
                              color="lagoon"
                              onClick={() => setSelectedUserId(u.id)}
                            >
                              <IconEye size={16} />
                            </ActionIcon>
                          </Tooltip>
                          <Tooltip label={u.role === 'admin' ? 'Demote to user' : 'Promote to admin'}>
                            <ActionIcon
                              variant="subtle"
                              color={u.role === 'admin' ? 'orange' : 'lagoon'}
                              disabled={isSelf || patchUser.isPending}
                              onClick={() => patchUser.mutate({ id: u.id, role: u.role === 'admin' ? 'user' : 'admin' })}
                            >
                              {u.role === 'admin' ? <IconShieldOff size={16} /> : <IconShieldCheck size={16} />}
                            </ActionIcon>
                          </Tooltip>
                          <Tooltip label={isDisabled ? 'Enable account' : 'Disable account'}>
                            <ActionIcon
                              variant="subtle"
                              color={isDisabled ? 'teal' : 'red'}
                              disabled={isSelf || patchUser.isPending}
                              onClick={() => patchUser.mutate({ id: u.id, disabled: !isDisabled })}
                            >
                              {isDisabled ? <IconUserCheck size={16} /> : <IconBan size={16} />}
                            </ActionIcon>
                          </Tooltip>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Card>
        </Tabs.Panel>

        <Tabs.Panel value="sessions">
          <Card withBorder radius="md" p={0} bg="white" style={{ overflowX: 'auto' }}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Tenant</Table.Th>
                  <Table.Th>Label</Table.Th>
                  <Table.Th>Phone</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Connected</Table.Th>
                  <Table.Th>Last Error</Table.Th>
                  <Table.Th ta="right">Actions</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(sessions.data?.data ?? []).length === 0 ? (
                  <Table.Tr>
                    <Table.Td colSpan={7}>
                      <Text size="sm" c="dimmed" ta="center" py="md">
                        No WhatsApp numbers have been added yet.
                      </Text>
                    </Table.Td>
                  </Table.Tr>
                ) : (
                  (sessions.data?.data ?? []).map((s) => (
                    <Table.Tr key={s.id}>
                      <Table.Td>
                        <Text
                          size="sm"
                          fw={600}
                          c="lagoon"
                          style={{ cursor: 'pointer' }}
                          onClick={() => openTenantByTenantId(s.tenantId)}
                        >
                          {s.tenantName}
                        </Text>
                      </Table.Td>
                      <Table.Td>{s.name}</Table.Td>
                      <Table.Td className="mono">{fmtPhone(s.phoneNumber)}</Table.Td>
                      <Table.Td>
                        <SessionBadge status={s.status} />
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {fmtDate(s.connectedAt)}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="red" className="truncate">
                          {s.lastError ?? '—'}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6} justify="flex-end" wrap="nowrap">
                          <Tooltip label={s.status === 'connected' ? 'Send test message' : 'Number must be connected'}>
                            <ActionIcon
                              variant="subtle"
                              color="teal"
                              disabled={s.status !== 'connected'}
                              onClick={() =>
                                setTestTarget({
                                  id: s.id,
                                  name: s.name,
                                  phoneNumber: s.phoneNumber,
                                  tenantName: s.tenantName,
                                })
                              }
                            >
                              <IconSend size={16} />
                            </ActionIcon>
                          </Tooltip>
                          <Tooltip label="Disconnect WhatsApp session">
                            <ActionIcon
                              variant="subtle"
                              color="red"
                              disabled={s.status === 'stopped' || s.status === 'new' || disconnectSession.isPending}
                              onClick={() => disconnectSession.mutate(s.id)}
                            >
                              <IconPlugConnectedX size={16} />
                            </ActionIcon>
                          </Tooltip>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))
                )}
              </Table.Tbody>
            </Table>
          </Card>
        </Tabs.Panel>
      </Tabs>

      <TenantWorkspaceDrawer
        userId={selectedUserId}
        onClose={() => setSelectedUserId(null)}
        onSendTest={(target) => setTestTarget(target)}
        onDisconnect={(sessionId) => disconnectSession.mutate(sessionId)}
        disconnecting={disconnectSession.isPending}
      />

      {testTarget && (
        <AdminTestMessageModal
          target={testTarget}
          onClose={() => setTestTarget(null)}
          onSent={refreshAll}
        />
      )}

      <Modal opened={modalOpen} onClose={close} title="Create user account" centered>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createUser.mutate();
          }}
        >
          <Stack>
            <TextInput
              label="Company / Tenant name"
              placeholder="Acme Ltd"
              value={company}
              onChange={(e) => setCompany(e.currentTarget.value)}
            />
            <TextInput
              label="Email"
              type="email"
              required
              placeholder="user@company.com"
              value={email}
              onChange={(e) => setEmail(e.currentTarget.value)}
            />
            <PasswordInput
              label="Password"
              required
              description="At least 8 characters"
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
            />
            <Select
              label="Role"
              value={role}
              onChange={(v) => setRole(v === 'admin' ? 'admin' : 'user')}
              data={[
                { value: 'user', label: 'User (tenant owner)' },
                { value: 'admin', label: 'Admin (full system access)' },
              ]}
            />
            <Group justify="flex-end" mt="xs">
              <Button variant="default" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" loading={createUser.isPending}>
                Create account
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </Stack>
  );
}

function TenantWorkspaceDrawer({
  userId,
  onClose,
  onSendTest,
  onDisconnect,
  disconnecting,
}: {
  userId: string | null;
  onClose: () => void;
  onSendTest: (target: TestTarget) => void;
  onDisconnect: (sessionId: string) => void;
  disconnecting: boolean;
}) {
  const workspace = useQuery({
    queryKey: ['admin-workspace', userId],
    queryFn: () => api<AdminUserWorkspace>(`/api/admin/users/${userId}/workspace`),
    enabled: !!userId,
    refetchInterval: 4000,
  });

  const ws = workspace.data;

  return (
    <Drawer
      opened={!!userId}
      onClose={onClose}
      position="right"
      size="xl"
      title={
        ws ? (
          <Group gap="xs">
            <Text fw={700} size="lg">
              {ws.user.tenantName}
            </Text>
            <Badge color={ws.user.role === 'admin' ? 'lagoon' : 'gray'} variant="light">
              {ws.user.role}
            </Badge>
            <Badge color={ws.user.disabledAt ? 'red' : 'teal'} variant="light">
              {ws.user.disabledAt ? 'Disabled' : 'Active'}
            </Badge>
          </Group>
        ) : (
          'Loading user workspace…'
        )
      }
    >
      {workspace.isLoading && (
        <Group justify="center" py="xl">
          <Loader />
        </Group>
      )}
      {workspace.isError && (
        <Alert color="red" variant="light">
          {(workspace.error as Error).message}
        </Alert>
      )}
      {ws && (
        <Stack gap="md">
          <Group justify="space-between" wrap="wrap" gap="xs">
            <Text size="sm" c="dimmed">
              {ws.user.email} · Joined {fmtDate(ws.user.createdAt)}
            </Text>
          </Group>

          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <StatCard
              label="Numbers"
              value={`${ws.user.connectedSessionCount} / ${ws.user.sessionCount}`}
              hint="Connected / total"
            />
            <StatCard label="Messages" value={ws.user.messageCount} hint="Total sent & received" />
            <StatCard label="API Keys" value={ws.user.apiKeyCount} hint="Active keys" />
            <StatCard label="Webhooks" value={ws.webhooks.length} hint="Configured" />
          </SimpleGrid>

          <Tabs defaultValue="numbers">
            <Tabs.List mb="md">
              <Tabs.Tab value="numbers" leftSection={<IconDeviceMobileMessage size={15} />}>
                Numbers ({ws.sessions.length})
              </Tabs.Tab>
              <Tabs.Tab value="messages" leftSection={<IconMessages size={15} />}>
                Messages ({ws.messages.length})
              </Tabs.Tab>
              <Tabs.Tab value="keys" leftSection={<IconKey size={15} />}>
                API keys ({ws.apiKeys.length})
              </Tabs.Tab>
              <Tabs.Tab value="webhooks" leftSection={<IconWebhook size={15} />}>
                Webhooks ({ws.webhooks.length})
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="numbers">
              {ws.sessions.length === 0 ? (
                <Card withBorder radius="md" p="lg">
                  <Text size="sm" c="dimmed" ta="center">
                    This user has not added any WhatsApp numbers yet.
                  </Text>
                </Card>
              ) : (
                <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
                  {ws.sessions.map((s) => (
                    <Card key={s.id} withBorder radius="lg" padding="md">
                      <Group justify="space-between" mb="xs" wrap="nowrap">
                        <Group gap="sm" wrap="nowrap">
                          <ThemeIcon size={36} radius="xl" variant="light" color={s.status === 'connected' ? 'teal' : 'gray'}>
                            <IconDeviceMobile size={18} />
                          </ThemeIcon>
                          <div>
                            <Text fw={600} size="sm">
                              {s.name}
                            </Text>
                            <Text size="xs" c="dimmed">
                              {s.phoneNumber ?? 'No number linked'}
                              {s.displayName ? ` · ${s.displayName}` : ''}
                            </Text>
                          </div>
                        </Group>
                      </Group>

                      <Group gap="xs" mb="xs">
                        <SessionBadge status={s.status} />
                        {s.busy && <Loader size="xs" />}
                      </Group>

                      {s.lastError && (
                        <Text size="xs" c={s.status === 'logged_out' || s.status === 'failed' ? 'red' : 'dimmed'} mb="xs">
                          {s.lastError}
                        </Text>
                      )}

                      <Group gap={6} mb="sm" wrap="nowrap">
                        <Text size="xs" c="dimmed">
                          ID
                        </Text>
                        <Text size="xs" className="mono" truncate>
                          {s.id}
                        </Text>
                        <CopyButton value={s.id}>
                          {({ copied, copy }) => (
                            <Tooltip label={copied ? 'Copied' : 'Copy session ID'}>
                              <ActionIcon size="xs" variant="subtle" onClick={copy}>
                                {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                              </ActionIcon>
                            </Tooltip>
                          )}
                        </CopyButton>
                      </Group>

                      <Group justify="space-between" wrap="wrap" gap="xs">
                        <Text size="xs" c="dimmed">
                          {s.connectedAt ? `Connected ${fmtDate(s.connectedAt)}` : `Added ${fmtDate(s.createdAt)}`}
                        </Text>
                        <Group gap={6}>
                          {s.status === 'connected' && (
                            <Button
                              size="xs"
                              variant="light"
                              color="teal"
                              leftSection={<IconSend size={13} />}
                              disabled={s.busy}
                              onClick={() =>
                                onSendTest({
                                  id: s.id,
                                  name: s.name,
                                  phoneNumber: s.phoneNumber,
                                  tenantName: ws.user.tenantName,
                                })
                              }
                            >
                              Send test
                            </Button>
                          )}
                          {s.status !== 'stopped' && s.status !== 'new' && (
                            <Tooltip label="Disconnect number">
                              <ActionIcon
                                size="sm"
                                variant="subtle"
                                color="red"
                                disabled={s.busy || disconnecting}
                                onClick={() => onDisconnect(s.id)}
                              >
                                <IconPlugConnectedX size={15} />
                              </ActionIcon>
                            </Tooltip>
                          )}
                        </Group>
                      </Group>
                    </Card>
                  ))}
                </SimpleGrid>
              )}
            </Tabs.Panel>

            <Tabs.Panel value="messages">
              <Card withBorder radius="md" p={0} style={{ overflowX: 'auto' }}>
                <Table striped highlightOnHover verticalSpacing="xs">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Dir</Table.Th>
                      <Table.Th>Number</Table.Th>
                      <Table.Th>Text</Table.Th>
                      <Table.Th>Status</Table.Th>
                      <Table.Th>Time</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {ws.messages.length === 0 ? (
                      <Table.Tr>
                        <Table.Td colSpan={5}>
                          <Text size="sm" c="dimmed" ta="center" py="md">
                            No messages yet.
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ) : (
                      ws.messages.map((m) => (
                        <Table.Tr key={m.id}>
                          <Table.Td>
                            <Badge size="xs" variant="light" color={m.direction === 'out' ? 'blue' : 'grape'}>
                              {m.direction}
                            </Badge>
                          </Table.Td>
                          <Table.Td className="mono" fz="xs">
                            {m.direction === 'out' ? m.to : m.from}
                          </Table.Td>
                          <Table.Td>
                            <Text size="xs" className="truncate">
                              {m.text ?? '—'}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <MessageBadge status={m.status} error={m.error} />
                          </Table.Td>
                          <Table.Td>
                            <Text size="xs" c="dimmed">
                              {fmtDate(m.createdAt)}
                            </Text>
                          </Table.Td>
                        </Table.Tr>
                      ))
                    )}
                  </Table.Tbody>
                </Table>
              </Card>
            </Tabs.Panel>

            <Tabs.Panel value="keys">
              <Card withBorder radius="md" p={0} style={{ overflowX: 'auto' }}>
                <Table striped verticalSpacing="xs">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Name</Table.Th>
                      <Table.Th>Prefix</Table.Th>
                      <Table.Th>Status</Table.Th>
                      <Table.Th>Last used</Table.Th>
                      <Table.Th>Created</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {ws.apiKeys.length === 0 ? (
                      <Table.Tr>
                        <Table.Td colSpan={5}>
                          <Text size="sm" c="dimmed" ta="center" py="md">
                            No API keys created.
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ) : (
                      ws.apiKeys.map((k) => (
                        <Table.Tr key={k.id}>
                          <Table.Td fw={500} fz="sm">
                            {k.name}
                          </Table.Td>
                          <Table.Td className="mono" fz="xs">
                            {k.prefix}…
                          </Table.Td>
                          <Table.Td>
                            <Badge size="xs" variant="light" color={k.revokedAt ? 'red' : 'teal'}>
                              {k.revokedAt ? 'Revoked' : 'Active'}
                            </Badge>
                          </Table.Td>
                          <Table.Td fz="xs" c="dimmed">
                            {fmtDate(k.lastUsedAt)}
                          </Table.Td>
                          <Table.Td fz="xs" c="dimmed">
                            {fmtDate(k.createdAt)}
                          </Table.Td>
                        </Table.Tr>
                      ))
                    )}
                  </Table.Tbody>
                </Table>
              </Card>
            </Tabs.Panel>

            <Tabs.Panel value="webhooks">
              <Card withBorder radius="md" p={0} style={{ overflowX: 'auto' }}>
                <Table striped verticalSpacing="xs">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>URL</Table.Th>
                      <Table.Th>Events</Table.Th>
                      <Table.Th>Status</Table.Th>
                      <Table.Th>Created</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {ws.webhooks.length === 0 ? (
                      <Table.Tr>
                        <Table.Td colSpan={4}>
                          <Text size="sm" c="dimmed" ta="center" py="md">
                            No webhooks configured.
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ) : (
                      ws.webhooks.map((w) => (
                        <Table.Tr key={w.id}>
                          <Table.Td className="mono truncate" fz="xs">
                            {w.url}
                          </Table.Td>
                          <Table.Td>
                            <Group gap={4}>
                              {w.events.map((ev) => (
                                <Badge key={ev} size="xs" variant="outline">
                                  {ev}
                                </Badge>
                              ))}
                            </Group>
                          </Table.Td>
                          <Table.Td>
                            <Badge size="xs" variant="light" color={w.enabled ? 'teal' : 'gray'}>
                              {w.enabled ? 'Enabled' : 'Disabled'}
                            </Badge>
                          </Table.Td>
                          <Table.Td fz="xs" c="dimmed">
                            {fmtDate(w.createdAt)}
                          </Table.Td>
                        </Table.Tr>
                      ))
                    )}
                  </Table.Tbody>
                </Table>
              </Card>
            </Tabs.Panel>
          </Tabs>
        </Stack>
      )}
    </Drawer>
  );
}

function AdminTestMessageModal({
  target,
  onClose,
  onSent,
}: {
  target: TestTarget;
  onClose: () => void;
  onSent: () => void;
}) {
  const [to, setTo] = useState('');
  const [text, setText] = useState('Hello from Hopline Admin! Test message.');
  const [sentId, setSentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: () =>
      api<Message>(`/api/admin/sessions/${target.id}/test-message`, {
        method: 'POST',
        body: { to, text },
      }),
    onSuccess: (msg) => {
      setError(null);
      setSentId(msg.id);
      onSent();
    },
    onError: (err) => setError((err as Error).message),
  });

  const live = useQuery({
    queryKey: ['admin-test-message', sentId],
    queryFn: () => api<Message>(`/api/admin/messages/${sentId}`),
    enabled: !!sentId,
    refetchInterval: (q) => (q.state.data && TERMINAL_STATUSES.has(q.state.data.status) ? false : 1500),
  });

  const m = live.data;

  return (
    <Modal opened onClose={onClose} title={`Send test message · ${target.tenantName} (${target.name})`} centered size="md">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send.mutate();
        }}
      >
        <Stack>
          <Text size="xs" c="dimmed">
            Sending from <span className="mono">{fmtPhone(target.phoneNumber)}</span>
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
                <Text size="xs" c="dimmed" className="mono" truncate>
                  ID: {sentId}
                </Text>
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
