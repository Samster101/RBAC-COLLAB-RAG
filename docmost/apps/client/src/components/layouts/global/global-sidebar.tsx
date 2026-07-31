import { useEffect, useState } from "react";
import { ScrollArea, Text, Divider, Modal } from "@mantine/core";
import {
  IconHome,
  IconStar,
  IconLayoutGrid,
  IconSettings,
  IconUserPlus,
} from "@tabler/icons-react";
import { Link, useLocation } from "react-router-dom";
import classes from "./global-sidebar.module.css";
import { useTranslation } from "react-i18next";
import { useAtom } from "jotai";
import { mobileSidebarAtom } from "@/components/layouts/global/hooks/atoms/sidebar-atom";
import { useToggleSidebar } from "@/components/layouts/global/hooks/hooks/use-toggle-sidebar";
import { useFavoritesQuery } from "@/features/favorite/queries/favorite-query";
import { getSpaceUrl } from "@/lib/config";
import { useDisclosure } from "@mantine/hooks";
import { WorkspaceInviteForm } from "@/features/workspace/components/members/components/workspace-invite-form";
import { CustomAvatar } from "@/components/ui/custom-avatar";
import { AvatarIconType } from "@/features/attachments/types/attachment.types";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom";

const mainNavItems = [
  { label: "Home", icon: IconHome, path: "/home" },
  { label: "Favorites", icon: IconStar, path: "/favorites" },
  { label: "Spaces", icon: IconLayoutGrid, path: "/spaces" },
];

export default function GlobalSidebar() {
  const { t } = useTranslation();
  const location = useLocation();
  const [active, setActive] = useState(location.pathname);
  const [mobileSidebarOpened] = useAtom(mobileSidebarAtom);
  const toggleMobileSidebar = useToggleSidebar(mobileSidebarAtom);
  const { data: favoriteSpacesData, isPending: isFavoritesPending } = useFavoritesQuery("space");
  const favoriteSpaces = favoriteSpacesData?.pages.flatMap((p) => p.items) ?? [];
  const sortedFavoriteSpaces = [...favoriteSpaces]
    .filter((fav) => fav.space)
    .sort((a, b) => {
      const cmp = (a.space!.name ?? "").localeCompare(b.space!.name ?? "", undefined, { sensitivity: "base" });
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
  const [inviteOpened, { open: openInvite, close: closeInvite }] =
    useDisclosure(false);
  const [currentUser] = useAtom(currentUserAtom);

  useEffect(() => {
    setActive(location.pathname);
  }, [location.pathname]);

  const handleNavClick = () => {
    if (mobileSidebarOpened) {
      toggleMobileSidebar();
    }
  };

  const user = currentUser?.user;
  const userInitial = user?.name ? user.name.charAt(0).toUpperCase() : "?";

  return (
    <div className={classes.navbar} data-global-sidebar>
      <ScrollArea w="100%" style={{ flex: 1 }}>
        <div className={classes.brandSection}>
          <div className={classes.brandName}>Docmost</div>
          <div className={classes.brandSub}>Knowledge Hub</div>
        </div>

        <div className={classes.section}>
          <Text className={classes.sectionHeader}>{t("Home")}</Text>
          {mainNavItems.map((item) => (
            <Link
              key={item.label}
              className={classes.link}
              data-active={active === item.path || undefined}
              to={item.path}
              onClick={handleNavClick}
            >
              <item.icon className={classes.linkIcon} stroke={1.5} />
              <span>{t(item.label)}</span>
            </Link>
          ))}
        </div>

        <Divider className={classes.divider} />

        <div className={classes.section}>
          <Text className={classes.sectionHeader}>{t("Favorite spaces")}</Text>
          {!isFavoritesPending && sortedFavoriteSpaces.length === 0 ? (
            <Text size="8px" style={{ color: "rgba(255,255,255,0.25)", padding: "0 9px" }}>
              {t("Favorite spaces appear here")}
            </Text>
          ) : (
            <>
              {sortedFavoriteSpaces.slice(0, 10).map((fav) => (
                <Link
                  key={fav.id}
                  className={classes.spaceItem}
                  to={getSpaceUrl(fav.space!.slug)}
                  onClick={handleNavClick}
                >
                  <CustomAvatar
                    name={fav.space!.name}
                    avatarUrl={fav.space!.logo}
                    type={AvatarIconType.SPACE_ICON}
                    color="initials"
                    variant="filled"
                    size={18}
                  />
                  <Text fw={500} lineClamp={1} inherit>
                    {fav.space!.name}
                  </Text>
                </Link>
              ))}
              {sortedFavoriteSpaces.length > 10 && (
                <Link
                  className={classes.spaceItem}
                  to="/spaces"
                  onClick={handleNavClick}
                >
                  <Text size="xs" c="dimmed">
                    {t("View all")}
                  </Text>
                </Link>
              )}
            </>
          )}
        </div>
      </ScrollArea>

      <div className={classes.bottomSection}>
        <Link
          className={classes.link}
          data-active={active.startsWith("/settings") || undefined}
          to="/settings/account/profile"
          onClick={handleNavClick}
        >
          <IconSettings className={classes.linkIcon} stroke={1.5} />
          <span>{t("Settings")}</span>
        </Link>
        <a
          className={classes.link}
          onClick={(e) => {
            e.preventDefault();
            openInvite();
          }}
          href="#"
        >
          <IconUserPlus className={classes.linkIcon} stroke={1.5} />
          <span>{t("Invite People")}</span>
        </a>

        {user && (
          <div className={classes.userPill}>
            <div className={classes.userAvatar}>{userInitial}</div>
            <div>
              <div className={classes.userName}>{user.name}</div>
              <div className={classes.userRole}>{user.email}</div>
            </div>
          </div>
        )}
      </div>

      <Modal
        size="550"
        opened={inviteOpened}
        onClose={closeInvite}
        title={t("Invite new members")}
        centered
      >
        <Divider size="xs" mb="xs" />
        <ScrollArea h="80%">
          <WorkspaceInviteForm onClose={closeInvite} />
        </ScrollArea>
      </Modal>
    </div>
  );
}
