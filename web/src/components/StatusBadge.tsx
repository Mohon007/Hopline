import { Badge, Tooltip } from '@mantine/core';

const SESSION: Record<string, { color: string; label: string }> = {
  new: { color: 'gray', label: 'Not connected' },
  connecting: { color: 'blue', label: 'Connecting' },
  qr: { color: 'yellow', label: 'Waiting for scan' },
  qr_timeout: { color: 'orange', label: 'QR expired' },
  connected: { color: 'teal', label: 'Connected' },
  reconnecting: { color: 'orange', label: 'Reconnecting' },
  logged_out: { color: 'red', label: 'Scan QR again' },
  stopped: { color: 'gray', label: 'Stopped' },
  failed: { color: 'red', label: 'Failed' },
};

const MESSAGE: Record<string, string> = {
  queued: 'gray',
  sending: 'blue',
  sent: 'cyan',
  delivered: 'teal',
  read: 'green',
  failed: 'red',
  unknown: 'orange',
  received: 'grape',
};

export function SessionBadge({ status }: { status: string }) {
  const s = SESSION[status] ?? { color: 'gray', label: status };
  return (
    <Badge color={s.color} variant="light">
      {s.label}
    </Badge>
  );
}

export function MessageBadge({ status, error }: { status: string; error?: string | null }) {
  const badge = (
    <Badge color={MESSAGE[status] ?? 'gray'} variant="light">
      {status}
    </Badge>
  );
  return error ? (
    <Tooltip label={error} multiline w={320} withArrow>
      {badge}
    </Tooltip>
  ) : (
    badge
  );
}
