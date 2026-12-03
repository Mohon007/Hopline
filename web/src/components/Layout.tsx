import type { ReactNode } from 'react';
import { NavLink as RouterLink, useLocation } from 'react-router-dom';
import { AppShell, Burger, Group, Menu, NavLink, Text, UnstyledButton, Avatar } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconBook2, IconChevronDown, IconDeviceMobileMessage, IconKey, IconLogout, IconMessages, IconWebhook } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type Me } from '../api';
import { Logo } from './Logo';

const NAV = [
  { to: '/numbers', label: 'Connected numbers', icon: IconDeviceMobileMessage },
  { to: '/api-keys', label: 'API keys', icon: IconKey },
  { to: '/messages', label: 'Message logs', icon: IconMessages },
  { to: '/webhooks', label: 'Webhooks', icon: IconWebhook },
  { to: '/docs', label: 'API docs', icon: IconBook2 },
];

export function Layout({ me, children }: { me: Me; children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure();
  const location = useLocation();
  const qc = useQueryClient();

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    qc.clear();
    window.location.href = '/login';
  };

  return (
    <AppShell header={{ height: 60 }} navbar={{ width: 250, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="lg">
      <AppShell.Header px="md">
        <Group h="100%" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" />
            <Logo />
          </Group>
          <Menu position="bottom-end" shadow="md" width={220}>
            <Menu.Target>
              <UnstyledButton>
                <Group gap={8}>
                  <Avatar size={30} radius="xl" color="lagoon">
                    {me.email.slice(0, 1).toUpperCase()}
                  </Avatar>
                  <div style={{ lineHeight: 1.1 }}>
                    <Text size="sm" fw={600} visibleFrom="xs">
                      {me.tenantName}
                    </Text>
                    <Text size="xs" c="dimmed" visibleFrom="xs">
                      {me.email}
                    </Text>
                  </div>
                  <IconChevronDown size={14} />
                </Group>
              </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item leftSection={<IconLogout size={16} />} onClick={logout}>
                Sign out
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            component={RouterLink}
            to={n.to}
            label={n.label}
            leftSection={<n.icon size={18} stroke={1.7} />}
            active={location.pathname.startsWith(n.to)}
            onClick={close}
            style={{ borderRadius: 8 }}
            mb={4}
          />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  );
}
