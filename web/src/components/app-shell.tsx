import { createLink, Link, Outlet, useMatchRoute, useNavigate } from "@tanstack/react-router";
import { EmptyState } from "@/components/empty-state";
import { CreateFolder } from "@/components/folder-actions";
import { LoadState } from "@/components/load-state";
import {
  AppBarItem,
  Sidebar,
  SidebarItem,
  type SidebarItemStatus,
  SidebarSection,
} from "@/components/sidebar";
import { SidebarLayout } from "@/components/split-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ChevronDown,
  Folder,
  Library,
  Lock,
  Plug,
  Plus,
  Settings,
  UserRound,
} from "@/components/ui/icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { clearToken, requireAuth } from "@/lib/auth";
import { formatAgo, formatCount } from "@/lib/format";
import { useFolders, useStatus, useWritable } from "@/lib/queries";

/** The row, handed the router's `href` and click handler so it navigates without a reload. */
const SidebarLink = createLink(SidebarItem);
/** The same, for the bar that stands in for the sidebar on a narrow screen. */
const BarLink = createLink(AppBarItem);

/** What the index is doing, at the foot of the sidebar: the one thing every page wants to know. */
function IndexStatus() {
  const status = useStatus();
  const data = status.data;

  if (status.isPending) {
    return <Skeleton className="h-8 w-full" />;
  }
  if (!data) {
    return <p className="text-destructive text-xs">Server unreachable</p>;
  }

  const { index } = data;
  const line = !index
    ? "Loading the model…"
    : index.syncing
      ? "Indexing…"
      : index.lastSync
        ? `Synced ${formatAgo(Date.parse(index.lastSync.at))}`
        : index.role === "reader"
          ? "Reading another process's index"
          : "Idle";

  // Loading the model or indexing: the dot turns amber and pulses until the index is ready again.
  const isBusy = !index || (index.syncing ?? false);

  return (
    <div className="flex flex-col gap-0.5 text-xs">
      <p className="flex items-center gap-1.5 font-medium" role="status">
        <Badge variant={isBusy ? "warning" : "positive"} pulse={isBusy} />
        {line}
      </p>
      {index ? (
        <>
          <p className="text-muted-foreground">
            {formatCount(index.files, "file")} · {formatCount(index.chunks, "chunk")}
          </p>
          <p className="truncate text-muted-foreground" title={index.docsDir}>
            {index.embedder}
          </p>
        </>
      ) : null}
    </div>
  );
}

function LockButton() {
  const status = useStatus();
  if (!status.data?.authRequired) {
    return null;
  }
  return (
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="Lock"
      hint="Forget the stored token"
      side="right"
      onClick={() => {
        clearToken();
        requireAuth();
      }}
      iconSlot={<Lock />}
    />
  );
}

/** Settings, at the foot of the sidebar; the theme is chosen there, under This device. */
function SettingsLink() {
  const matchRoute = useMatchRoute();
  return (
    <SidebarLink
      to="/settings"
      label="Settings"
      iconSlot={<Settings />}
      active={Boolean(matchRoute({ to: "/settings", fuzzy: true }))}
    />
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2 font-semibold text-sm tracking-tight">
      <Library className="size-4 shrink-0" aria-hidden />
      ragdown
    </div>
  );
}

/** Plug for a folder on MCP, a person for a human-only one: the one fact the rail adds. */
const markerOf = (mcp: boolean) => (mcp ? <Plug /> : <UserRound />);
const markerText = (mcp: boolean) => (mcp ? "on MCP" : "human-only");
const statusOf = (mcp: boolean): SidebarItemStatus => ({
  label: markerText(mcp),
  iconSlot: markerOf(mcp),
});

function Nav() {
  const matchRoute = useMatchRoute();
  const folders = useFolders();
  const navigate = useNavigate();
  const writable = useWritable();
  const list = folders.data?.folders ?? [];
  return (
    <SidebarSection
      as="nav"
      label="Main"
      title="Folders"
      actionSlot={
        writable ? (
          <CreateFolder
            triggerSlot={
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="Create folder"
                side="right"
                iconSlot={<Plus />}
              />
            }
            onCreated={(folder) =>
              void navigate({ to: "/f/$folder", params: { folder: folder.name } })
            }
          />
        ) : undefined
      }
      status={
        <LoadState
          query={folders}
          what="the folders"
          count={list.length}
          compact
          rows={2}
          emptySlot={<EmptyState compact title="No folders yet." className="px-2" />}
        />
      }
      contentSlot={list.map((folder) => (
        <SidebarLink
          key={folder.name}
          to="/f/$folder"
          params={{ folder: folder.name }}
          label={folder.title}
          iconSlot={<Folder />}
          status={statusOf(folder.mcp)}
          count={folder.files}
          title={`${folder.title}: ${formatCount(folder.files, "file")}, ${markerText(folder.mcp)}`}
          active={Boolean(
            matchRoute({ to: "/f/$folder", params: { folder: folder.name }, fuzzy: true }),
          )}
        />
      ))}
    />
  );
}

/**
 * The sidebar's folder list, for narrow screens where the sidebar is hidden: a menu named after the
 * open folder. Making a folder stays in Settings there, one tap away.
 */
function FolderSwitcher() {
  const folders = useFolders();
  const matchRoute = useMatchRoute();
  const list = folders.data?.folders ?? [];
  const open = matchRoute({ to: "/f/$folder", fuzzy: true });
  const current = open ? list.find((folder) => folder.name === open.folder) : undefined;
  if (list.length === 0) {
    return null;
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="min-w-0 max-w-40 gap-1"
          iconSlot={<Folder />}
          content={
            <>
              <span className="truncate">{current?.title ?? "Folders"}</span>
              <span className="sr-only">, switch folder</span>
            </>
          }
          trailingSlot={<ChevronDown />}
        />
      </MenuTrigger>
      <MenuContent align="start" className="max-h-80">
        {list.map((folder) => (
          <MenuItem
            key={folder.name}
            iconSlot={markerOf(folder.mcp)}
            label={folder.title}
            trailing={folder.name === current?.name ? "✓" : formatCount(folder.files, "file")}
            linkSlot={<Link to="/f/$folder" params={{ folder: folder.name }} />}
          />
        ))}
        <MenuSeparator />
        <MenuItem
          iconSlot={<Settings />}
          label="Manage folders"
          linkSlot={<Link to="/settings" />}
        />
      </MenuContent>
    </Menu>
  );
}

export function AppShell() {
  return (
    <SidebarLayout
      className="h-full w-full overflow-hidden bg-background text-foreground"
      sidebarPosition="start"
      sidebarWidth="auto"
      divider="none"
      // Under `md` the sidebar's furniture moves to a bar, the folder list into a menu.
      sidebarHideBelow="md"
      brandSlot={<Brand />}
      navSlot={<FolderSwitcher />}
      navLabel="Main"
      actionSlot={
        <>
          <BarLink
            to="/settings"
            label="Settings"
            iconSlot={<Settings />}
            activeProps={{ active: true }}
          />
          <LockButton />
        </>
      }
      sidebarSlot={
        <Sidebar
          className="w-56"
          headerSlot={<Brand />}
          contentSlot={<Nav />}
          footerClassName="gap-3 px-4 py-3"
          footerSlot={
            <>
              <IndexStatus />
              <div className="-mx-2 flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <SettingsLink />
                </div>
                <LockButton />
              </div>
            </>
          }
        />
      }
      contentSlot={
        <main className="h-full min-h-0 overflow-y-auto md:overflow-hidden">
          <Outlet />
        </main>
      }
    />
  );
}
