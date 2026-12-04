import type { ReactNode } from 'react';
import { Link, NavLink as RouterLink, useLocation } from 'react-router-dom';
import { AppShell, Avatar, Badge, Burger, Divider, Group, Menu, NavLink, Text, UnstyledButton } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconBook2,
  IconChevronDown,
  IconDeviceMobileMessage,
  IconHome,
  IconKey,
  IconLogout,
  IconMessages,
  IconShieldLock,
  IconWebhook,
} from '@tabler/icons-react';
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
    window.location.href = '/';
  };

  return (
    <AppShell header={{ height: 60 }} navbar={{ width: 250, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="lg">
      <AppShell.Header px="md">
        <Group h="100%" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" />
            <Link to="/" style={{ textDecoration: 'none', color: 'inherit' }}>
              <Logo />
            </Link>
          </Group>
          <Menu position="bottom-end" shadow="md" width={220}>
            <Menu.Target>
              <UnstyledButton>
                <Group gap={8}>
                  <Avatar size={30} radius="xl" color="lagoon">
                    {me.email.slice(0, 1).toUpperCase()}
                  </Avatar>
                  <div style={{ lineHeight: 1.1 }}>
                    <Group gap={6}>
                      <Text size="sm" fw={600} visibleFrom="xs">
                        {me.tenantName}
                      </Text>
                      {me.role === 'admin' && (
                        <Badge size="xs" color="lagoon" variant="light" visibleFrom="xs">
                          Admin
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c="dimmed" visibleFrom="xs">
                      {me.email}
                    </Text>
                  </div>
                  <IconChevronDown size={14} />
                </Group>
              </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item component={Link} to="/" leftSection={<IconHome size={16} />}>
                Home page
              </Menu.Item>
              <Menu.Divider />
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
        {me.role === 'admin' && (
          <>
            <Divider my="sm" label="Administration" labelPosition="left" />
            <NavLink
              component={RouterLink}
              to="/admin"
              label="Admin console"
              leftSection={<IconShieldLock size={18} stroke={1.7} />}
              active={location.pathname.startsWith('/admin')}
              onClick={close}
              style={{ borderRadius: 8 }}
            />
          </>
        )}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  );
}
