import { Card, Code, Stack, Table, Tabs, Text, Title } from '@mantine/core';
import { usePublicConfig } from '../App';
import { examples, ERROR_CODES, MESSAGE_STATUSES } from './docsContent';

export function DocsPage() {
  const cfg = usePublicConfig();
  const base = cfg.data?.publicUrl ?? window.location.origin;
  const ex = examples(base);

  return (
    <Stack maw={980}>
      <div>
        <Title order={2}>API docs</Title>
        <Text c="dimmed" size="sm">
          Base URL <Code>{base}</Code>. Authenticate with <Code>Authorization: Bearer YOUR_API_KEY</Code>. Call the API only from your server.
        </Text>
      </div>

      <Card withBorder radius="lg">
        <Title order={4} mb="xs">
          Send a text message
        </Title>
        <Text size="sm" mb="sm">
          <Code>POST /v1/messages</Code> with <Code>sessionId</Code> (from <i>Connected numbers</i>), <Code>to</Code> (international format,
          e.g. <Code>+8801712345678</Code>) and <Code>text</Code> (max 4096 characters). A <b>202</b> response means the message is stored and
          will be sent; keep the returned <Code>id</Code>. Send an <Code>Idempotency-Key</Code> header so retries never create duplicates: the
          same key and body returns the original message, the same key with a different body returns <b>409</b>.
        </Text>
        <Tabs defaultValue="curl">
          <Tabs.List>
            <Tabs.Tab value="curl">curl</Tabs.Tab>
            <Tabs.Tab value="laravel">PHP / Laravel</Tabs.Tab>
            <Tabs.Tab value="response">Response</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="curl" pt="sm">
            <Code block>{ex.curlSend}</Code>
          </Tabs.Panel>
          <Tabs.Panel value="laravel" pt="sm">
            <Code block>{ex.laravelSend}</Code>
          </Tabs.Panel>
          <Tabs.Panel value="response" pt="sm">
            <Code block>{ex.sendResponse}</Code>
          </Tabs.Panel>
        </Tabs>
      </Card>

      <Card withBorder radius="lg">
        <Title order={4} mb="xs">
          Check a message status
        </Title>
        <Code block>{ex.curlStatus}</Code>
        <Table mt="md" fz="sm" withTableBorder>
          <Table.Tbody>
            {MESSAGE_STATUSES.map(([s, d]) => (
              <Table.Tr key={s}>
                <Table.Td w={120}>
                  <Code>{s}</Code>
                </Table.Td>
                <Table.Td>{d}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>

      <Card withBorder radius="lg">
        <Title order={4} mb="xs">
          Webhooks
        </Title>
        <Text size="sm" mb="sm">
          Each event is a JSON <Code>POST</Code> with headers <Code>Hopline-Event-Id</Code>, <Code>Hopline-Event-Type</Code>,{' '}
          <Code>Hopline-Timestamp</Code> and <Code>Hopline-Signature: t=&lt;timestamp&gt;,v1=&lt;hex&gt;</Code>. The signature is
          HMAC-SHA256 of <Code>{'{timestamp}.{eventId}.{rawBody}'}</Code> with your endpoint’s signing secret. Reject events older than 5 minutes,
          ignore event ids you have already processed, and reply 2xx quickly. Timeouts, 408, 429 and 5xx responses are retried with backoff;
          other 4xx responses are not.
        </Text>
        <Tabs defaultValue="laravel">
          <Tabs.List>
            <Tabs.Tab value="laravel">Laravel receiver</Tabs.Tab>
            <Tabs.Tab value="received">message.received</Tabs.Tab>
            <Tabs.Tab value="status">message.status</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="laravel" pt="sm">
            <Code block>{ex.laravelWebhook}</Code>
          </Tabs.Panel>
          <Tabs.Panel value="received" pt="sm">
            <Code block>{ex.receivedEvent}</Code>
          </Tabs.Panel>
          <Tabs.Panel value="status" pt="sm">
            <Code block>{ex.statusEvent}</Code>
          </Tabs.Panel>
        </Tabs>
      </Card>

      <Card withBorder radius="lg">
        <Title order={4} mb="xs">
          Errors
        </Title>
        <Text size="sm" mb="sm">
          Errors look like <Code>{'{"error":{"code":"invalid_number","message":"..."}}'}</Code>.
        </Text>
        <Table fz="sm" withTableBorder>
          <Table.Tbody>
            {ERROR_CODES.map(([http, code, d]) => (
              <Table.Tr key={code}>
                <Table.Td w={70}>{http}</Table.Td>
                <Table.Td w={220}>
                  <Code>{code}</Code>
                </Table.Td>
                <Table.Td>{d}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>
    </Stack>
  );
}
