"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { navigationGroups, type NavigationGroupId } from "@/lib/navigation";
import { SystemPreferencesProvider } from "@/features/settings/preferences-context";

type AppShellProps = {
  children: React.ReactNode;
  userEmail?: string | null;
  userId?: string | null;
  visualStyle?: string;
  density?: string;
  categoryBadgeStyle?: string;
  contentWidth?: string;
  animationLevel?: string;
  cardEffect?: string;
  borderStyle?: string;
};

type NavigationPreferences = {
  collapsed: boolean;
  openGroups: NavigationGroupId[];
};

export function AppShell({
  children,
  userEmail,
  userId,
  visualStyle = "classic",
  density = "comfortable",
  categoryBadgeStyle = "solid",
  contentWidth = "standard",
  animationLevel = "soft",
  cardEffect = "normal",
  borderStyle = "medium",
}: AppShellProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<NavigationGroupId[]>([]);
  const closeMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);

  const contentWidthClass =
    contentWidth === "compact"
      ? "max-w-6xl"
      : contentWidth === "wide"
        ? "max-w-[96rem]"
        : contentWidth === "full"
          ? "max-w-none"
          : "max-w-7xl";

  const storageKey = useMemo(
    () => (userEmail ? `hubvz:sidebar-preferences:v2:${userEmail}` : "hubvz:sidebar-preferences:v2"),
    [userEmail],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) {
        setSidebarCollapsed(true);
        setOpenGroups([]);
        return;
      }

      const parsed = JSON.parse(raw) as Partial<NavigationPreferences>;
      const nextOpenGroups = Array.isArray(parsed.openGroups)
        ? parsed.openGroups.filter((value): value is NavigationGroupId => navigationGroups.some((group) => group.id === value))
        : [];

      setSidebarCollapsed(Boolean(parsed.collapsed));
      setOpenGroups(nextOpenGroups);
    } catch (error) {
      console.error("Erro técnico ao carregar preferências da sidebar:", error);
      setSidebarCollapsed(true);
      setOpenGroups([]);
    }
  }, [storageKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const payload: NavigationPreferences = {
        collapsed: sidebarCollapsed,
        openGroups,
      };
      window.localStorage.setItem(storageKey, JSON.stringify(payload));
    } catch (error) {
      console.error("Erro técnico ao salvar preferências da sidebar:", error);
    }
  }, [openGroups, sidebarCollapsed, storageKey]);

  function toggleGroup(groupId: NavigationGroupId) {
    setOpenGroups((current) =>
      current.includes(groupId) ? current.filter((value) => value !== groupId) : [...current, groupId],
    );
  }

  function openGroupFromCollapsed(groupId: NavigationGroupId) {
    setSidebarCollapsed(false);
    setOpenGroups([groupId]);
  }

  return (
    <SystemPreferencesProvider userId={userId}>
    <div
      className="hub-shell hub-design-v2 min-h-screen lg:flex"
      data-visual-style={visualStyle}
      data-density={density}
      data-category-badge-style={categoryBadgeStyle}
      data-content-width={contentWidth}
      data-animation-level={animationLevel}
      data-animations={animationLevel === "off" ? "off" : "on"}
      data-navigation-motion="enabled"
      data-card-effect={cardEffect}
      data-interactive-cards={cardEffect === "normal" ? "off" : "on"}
      data-card-glow={cardEffect === "soft_glow" || cardEffect === "strong_glow" ? "on" : "off"}
      data-border-style={borderStyle}
      data-surface-radius={borderStyle}
      data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
    >
      <Sidebar
        groups={navigationGroups}
        collapsed={sidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        openGroups={openGroups}
        onCloseMobile={closeMobileSidebar}
        onToggleCollapsed={() => setSidebarCollapsed((current) => !current)}
        onToggleGroup={toggleGroup}
        onOpenGroup={openGroupFromCollapsed}
      />
      <div className="min-w-0 flex-1">
        <Topbar
          groups={navigationGroups}
          userEmail={userEmail}
          collapsed={sidebarCollapsed}
          openGroups={openGroups}
          onToggleCollapsed={() => setSidebarCollapsed((current) => !current)}
          onToggleGroup={toggleGroup}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        />
        <main className={`mx-auto w-full ${contentWidthClass} px-4 py-5 sm:px-6 lg:px-8 lg:py-8`}>
          {children}
        </main>
      </div>
    </div>
    </SystemPreferencesProvider>
  );
}
