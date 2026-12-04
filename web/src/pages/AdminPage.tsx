import { useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  PasswordInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import {
  IconBan,
  IconDeviceMobileMessage,
  IconPlugConnectedX,
  IconPlus,
  IconShieldCheck,
  IconShieldOff,
  IconUserCheck,
  IconUsers,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, type AdminOverview, type AdminSessionRow, type AdminUserRow, type Me } from '../api';
import { SessionBadge } from '../components/StatusBadge';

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

  const overview = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => api<AdminOverview>('/api/admin/overview'),
  });
  const users = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => api<{ data: AdminUserRow[] }>('/api/admin/users'),
  });
  const sessions = useQuery({
    queryKey: ['admin-sessions'],
    queryFn: () => api<{ data: AdminSessionRow[] }>('/api/admin/sessions'),
  });

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['admin-overview'] });
    qc.invalidateQueries({ queryKey: ['admin-users'] });
    qc.invalidateQueries({ queryKey: ['admin-sessions'] });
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

  const ov = overview.data;

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-end">
        <div>
          <Title order={2}>Admin Console</Title>
          <Text size="sm" c="dimmed">
            System-wide overview of all tenants, user roles, and connected WhatsApp numbers.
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
                    <Table.Tr key={u.id}>
                      <Table.Td fw={500}>{u.tenantName}</Table.Td>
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
                        {u.connectedSessionCount} / {u.sessionCount}
                      </Table.Td>
                      <Table.Td>{u.messageCount}</Table.Td>
                      <Table.Td>{u.apiKeyCount}</Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {fmtDate(u.createdAt)}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6} justify="flex-end" wrap="nowrap">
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
                      <Table.Td fw={500}>{s.tenantName}</Table.Td>
                      <Table.Td>{s.name}</Table.Td>
                      <Table.Td className="mono">{s.phoneNumber ? `+${s.phoneNumber}` : '—'}</Table.Td>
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
                        <Group justify="flex-end">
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
