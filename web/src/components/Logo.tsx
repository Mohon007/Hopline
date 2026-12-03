import { Group, Text } from '@mantine/core';
import { usePublicConfig } from '../App';

export function LogoMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="16" fill="#0b6e75" />
      <path d="M14 40c6-14 14-20 22-20h6l-5-6m5 6-5 6" fill="none" stroke="#fff" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="16" cy="44" r="4" fill="#ffd166" />
      <circle cx="48" cy="42" r="4" fill="#fff" />
    </svg>
  );
}

export function Logo() {
  const cfg = usePublicConfig();
  return (
    <Group gap={10}>
      <LogoMark />
      <Text fw={700} size="lg" style={{ letterSpacing: -0.3 }}>
        {cfg.data?.appName ?? 'Hopline'}
      </Text>
    </Group>
  );
}
