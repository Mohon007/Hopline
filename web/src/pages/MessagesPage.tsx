import { useState } from 'react';
import { Button, Card, Group, SegmentedControl, Select, Stack, Table, Text, Title, Tooltip } from '@mantine/core';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { IconArrowDownLeft, IconArrowUpRight, IconRefresh } from '@tabler/icons-react';
import { api, fmtDate, type Message, type WaSession } from '../api';
import { MessageBadge } from '../components/StatusBadge';

const STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'unknown', 'received'];

export function MessagesPage() {
  const [direction, setDirection] = useState('all');
  const [status, setStatus] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);

  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<{ data: WaSession[] }>('/api/wa-sessions').then((r) => r.data) });
  const sessionName = (id: string) => sessions.data?.find((s) => s.id === id)?.name ?? id.slice(0, 8);

  const messages = useInfiniteQuery({
    queryKey: ['messages', direction, status, sessionId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ limit: '50' });
      if (direction !== 'all') q.set('direction', direction);
      if (status) q.set('status', status);
      if (sessionId) q.set('sessionId', sessionId);
      if (pageParam) q.set('before', pageParam);
      return api<{ data: Message[]; nextBefore: string | null }>(`/api/messages?${q}`);
    },
    getNextPageParam: (last) => last.nextBefore,
    refetchInterval: 5000,
  });
  const rows = messages.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <div>
          <Title order={2}>Message logs</Title>
          <Text c="dimmed" size="sm">
            Statuses update from real WhatsApp events: sent → delivered → read. “unknown” means a send was interrupted and was not retried.
          </Text>
        </div>
        <Button variant="default" leftSection={<IconRefresh size={16} />} onClick={() => messages.refetch()} loading={messages.isFetching}>
          Refresh
        </Button>
      </Group>

      <Group>
        <SegmentedControl
          value={direction}
          onChange={setDirection}
          data={[
            { value: 'all', label: 'All' },
            { value: 'out', label: 'Sent' },
            { value: 'in', label: 'Received' },
          ]}
        />
        <Select placeholder="Any status" clearable data={STATUSES} value={status} onChange={setStatus} w={160} />
        <Select
          placeholder="Any number"
          clearable
          data={sessions.data?.map((s) => ({ value: s.id, label: `${s.name}${s.phoneNumber ? ` (${s.phoneNumber})` : ''}` })) ?? []}
          value={sessionId}
          onChange={setSessionId}
          w={240}
        />
      </Group>

      <Card withBorder radius="lg" padding={0}>
        <Table.ScrollContainer minWidth={800}>
          <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Time</Table.Th>
                <Table.Th />
                <Table.Th>Contact</Table.Th>
                <Table.Th>Number</Table.Th>
                <Table.Th>Message</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((m) => (
                <Table.Tr key={m.id}>
                  <Table.Td>
                    <Tooltip label={`ID ${m.id}`}>
                      <Text size="sm">{fmtDate(m.createdAt)}</Text>
                    </Tooltip>
                  </Table.Td>
                  <Table.Td>
                    {m.direction === 'out' ? (
                      <IconArrowUpRight size={16} color="var(--mantine-color-lagoon-8)" />
                    ) : (
                      <IconArrowDownLeft size={16} color="var(--mantine-color-grape-6)" />
                    )}
                  </Table.Td>
                  <Table.Td className="mono">{m.to ?? m.from}</Table.Td>
                  <Table.Td>{sessionName(m.sessionId)}</Table.Td>
                  <Table.Td>
                    <Text size="sm" className="truncate" title={m.text ?? ''}>
                      {m.text ?? <i>[{m.type}]</i>}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <MessageBadge status={m.status} error={m.error} />
                  </Table.Td>
                </Table.Tr>
              ))}
              {!messages.isLoading && rows.length === 0 && (
                <Table.Tr>
                  <Table.Td colSpan={6}>
                    <Text c="dimmed" ta="center" py="lg">
                      No messages yet.
                    </Text>
                  </Table.Td>
                </Table.Tr>
              )}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>
      {messages.hasNextPage && (
        <Group justify="center">
          <Button variant="default" onClick={() => messages.fetchNextPage()} loading={messages.isFetchingNextPage}>
            Load older
          </Button>
        </Group>
      )}
    </Stack>
  );
}
