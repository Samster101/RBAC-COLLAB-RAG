import { Group, UnstyledButton, Text } from "@mantine/core";
import {
  IconHome,
  IconStar,
  IconLayoutGrid,
  IconSparkles,
} from "@tabler/icons-react";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import classes from "./top-navbar.module.css";
import useToggleAside from "@/hooks/use-toggle-aside.tsx";
import { asideStateAtom } from "@/components/layouts/global/hooks/atoms/sidebar-atom.ts";
import { useAtomValue } from "jotai";
import type { MouseEvent } from "react";

const ICON_SIZE = 18;

export interface NavItem {
  label: string;
  path: string;
  icon: React.ComponentType<{
    size?: number | string;
    stroke?: number | string;
  }>;
  matchPattern?: (pathname: string) => boolean;
  visible?: boolean;
}

export function useNavItems(): NavItem[] {
  const { t } = useTranslation();

  const navItems: NavItem[] = [
    {
      label: t("Home"),
      path: "/home",
      icon: IconHome,
      matchPattern: (pathname) => pathname === "/home",
    },
    {
      label: t("Spaces"),
      path: "/spaces",
      icon: IconLayoutGrid,
      matchPattern: (pathname) =>
        pathname === "/spaces" || pathname.startsWith("/s/"),
    },
    {
      label: t("Favorites"),
      path: "/favorites",
      icon: IconStar,
      matchPattern: (pathname) => pathname === "/favorites",
    },
    {
      label: t("AI Chat"),
      path: "/ai",
      icon: IconSparkles,
      matchPattern: (pathname) => pathname.startsWith("/ai"),
    },
  ];

  return navItems.filter((item) => item.visible !== false);
}

export default function TopNavbar() {
  const location = useLocation();
  const navItems = useNavItems();
  const toggleAside = useToggleAside();
  const asideState = useAtomValue(asideStateAtom);
  const isPageRoute = location.pathname.includes("/p/");

  const isActive = (item: NavItem) => {
    if (
      item.path === "/ai" &&
      isPageRoute &&
      asideState.tab === "chat" &&
      asideState.isAsideOpen
    ) {
      return true;
    }
    if (item.matchPattern) {
      return item.matchPattern(location.pathname);
    }
    return location.pathname === item.path;
  };

  const handleNavClick = (
    item: NavItem,
    event: MouseEvent<HTMLAnchorElement>,
  ) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.button === 1
    ) {
      return;
    }

    if (item.path === "/ai" && isPageRoute) {
      event.preventDefault();
      toggleAside("chat");
    }
  };

  return (
    <nav className={classes.navbar}>
      <Group gap="xs" justify="center" wrap="nowrap">
        {navItems.map((item) => {
          const active = isActive(item);
          return (
            <UnstyledButton
              key={item.path}
              component={Link}
              to={item.path}
              className={classes.navItem}
              data-active={active || undefined}
              onClick={(event) => handleNavClick(item, event)}
            >
              <item.icon size={ICON_SIZE} stroke={1.5} />
              <Text size="sm" fw={500} className={classes.navLabel}>
                {item.label}
              </Text>
            </UnstyledButton>
          );
        })}
      </Group>
    </nav>
  );
}
