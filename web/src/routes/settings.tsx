import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { CardLayout } from "@/components/card-layout";
import { ConfirmButton } from "@/components/confirm-button";
import { EmptyState } from "@/components/empty-state";
import {
  CreateFolder,
  DeleteFolder,
  EditFolder,
  McpConfig,
  McpOffHint,
  RenameFolder,
  RootMcpConfig,
} from "@/components/folder-actions";
import { List } from "@/components/list";
import { ListItem } from "@/components/list-item";
import { LoadError, LoadState } from "@/components/load-state";
import { PageLayout } from "@/components/page-layout";
import { PropertyList, PropertyRow } from "@/components/property-list";
import { Section } from "@/components/section";
import { EditServerSettings } from "@/components/server-settings";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Code } from "@/components/ui/code";
import {
  ArrowLeft,
  Copy,
  Folder as FolderIcon,
  FolderPen,
  Pencil,
  Plus,
  Trash2,
} from "@/components/ui/icons";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ThemePicker } from "@/components/ui/theme-picker";
import { useToast } from "@/components/ui/toast";
import { UsageSection } from "@/components/usage";
import type { Folder, Status } from "@/lib/api";
import { clearToken, getToken, requireAuth } from "@/lib/auth";
import { formatAgo, formatCount } from "@/lib/format";
import { useDeleteLooseFile, useFolders, useStatus, useWritable } from "@/lib/queries";

export type SettingsTab = "folders" | "device" | "server" | "usage";

const TABS: { value: SettingsTab; label: string }[] = [
  { value: "folders", label: "Folders" },
  { value: "device", label: "This device" },
  { value: "server", label: "Server" },
  { value: "usage", label: "Usage" },
];

/**
 * The folders, what this device remembers, and how the server is set up, one tab each. The
 * server's settings start as environment variables, so each row names its variable; the ones that
 * can change while it runs are edited here, and a value saved here wins over its variable. The open
 * tab is in the URL, so a link can land on one.
 */
export function SettingsPage() {
  const status = useStatus();
  const writable = useWritable();
  const { tab = "folders" } = useSearch({ from: "/settings" });
  const [editing, setEditing] = useState(false);
  const navigate = useNavigate({ from: "/settings" });

  useEffect(() => {
    document.title = "Settings · ragdown";
  }, []);

  return (
    // The root wraps the page so the list in the header and the panels in the body are one set.
    <Tabs
      className="h-full"
      value={tab}
      onValueChange={(next) =>
        void navigate({
          search: next === "folders" ? {} : { tab: next as SettingsTab },
          replace: true,
        })
      }
    >
      <PageLayout
        title="Settings"
        description="Folders, how this device shows ragdown, how the server is set up, and how search is used."
        width="prose"
        backSlot={
          // Under `md` the sidebar is gone, and its folder links with it.
          <Link to="/" className="inline-flex items-center gap-1 md:hidden">
            <ArrowLeft className="size-3.5" aria-hidden />
            Documents
          </Link>
        }
        headerContentSlot={
          <TabsList aria-label="Settings" className="self-start">
            {TABS.map((t) => (
              <TabsTrigger key={t.value} value={t.value}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        }
        contentClassName="py-6"
        contentSlot={
          <>
            <TabsContent value="folders" className="mt-0">
              <FoldersSection writable={writable} />
            </TabsContent>
            <TabsContent value="device" className="mt-0">
              <Section
                description="Kept on this device, in this browser's storage. Other devices and browsers keep their own."
                contentSlot={
                  <div className="flex flex-col gap-4">
                    <CardLayout
                      title="Appearance"
                      description="System follows the device's light or dark setting."
                      // Uncontrolled: bound to the same stored preference as the sidebar's toggle.
                      contentSlot={<ThemePicker />}
                    />
                    <AccessCard status={status.data} loading={status.isPending} />
                  </div>
                }
              />
            </TabsContent>
            <TabsContent value="server" className="mt-0">
              <Section
                description="What the index is doing, then how the server is set up. Each setting starts as an environment variable; the embedder, watching, the /mcp address, the query log, advertising on the network and the search defaults can be changed here, and a value saved here wins over its variable."
                actionSlot={
                  writable && status.data ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditing(true)}
                      iconSlot={<Pencil />}
                      content="Edit settings"
                    />
                  ) : null
                }
                contentSlot={
                  status.isError ? (
                    <LoadError
                      error={status.error}
                      onRetry={status.refetch}
                      what="the server status"
                    />
                  ) : (
                    <div className="flex flex-col gap-4">
                      <IndexStatusCard status={status.data} loading={status.isPending} />
                      <IndexSettingsCard status={status.data} loading={status.isPending} />
                      <HookCard status={status.data} loading={status.isPending} />
                    </div>
                  )
                }
              />
              {editing && status.data ? (
                <EditServerSettings
                  settings={status.data.settings}
                  onClose={() => setEditing(false)}
                />
              ) : null}
            </TabsContent>
            <TabsContent value="usage" className="mt-0">
              <UsageSection />
            </TabsContent>
          </>
        }
      />
    </Tabs>
  );
}

/** Which of a folder's dialogs is up. By name, so the dialog reads the folder as it now is. */
type FolderDialog = { kind: "mcp" | "edit" | "rename" | "delete"; name: string };

/**
 * The folders are the one thing set from here rather than the environment: each one's
 * `.ragdown.json` holds its title, whether MCP serves it and its own search defaults, and the
 * server reads it back. A row shows a folder; every change to one is a dialog opened from it.
 */
function FoldersSection({ writable }: { writable: boolean }) {
  const folders = useFolders();
  const navigate = useNavigate();
  const loose = folders.data?.loose_files ?? [];
  const list = folders.data?.folders ?? [];
  const unrelated = useStatus().data?.settings.hook.unrelated_score;
  const lowScore = list.filter((folder) => scoreTooLow(folder.hook.min_score, unrelated));
  const [dialog, setDialog] = useState<FolderDialog | null>(null);
  const open = dialog ? list.find((folder) => folder.name === dialog.name) : undefined;
  const close = () => setDialog(null);

  return (
    <Section
      description="Top-level folders of the docs directory. Each has its own search, and its own MCP address while MCP is on for it."
      actionSlot={
        writable ? (
          <CreateFolder
            triggerSlot={
              <Button variant="outline" size="sm" iconSlot={<Plus />} content="Create folder" />
            }
            onCreated={(folder) =>
              void navigate({ to: "/f/$folder", params: { folder: folder.name } })
            }
          />
        ) : undefined
      }
      contentSlot={
        <div className="flex flex-col gap-4">
          <McpOffHint link={false} />
          {loose.length > 0 ? <LooseFiles files={loose} writable={writable} /> : null}
          {lowScore.length > 0 ? (
            <Alert
              variant="warning"
              title={`${lowScore.map((folder) => folder.title).join(", ")}: the minimum score is too low`}
              description={`An unrelated prompt scores up to ${unrelated} on this embedder, so a minimum score at or under that injects documents into prompts they have nothing to do with. Edit the folder and clear its minimum score, or raise it.`}
            />
          ) : null}
          <LoadState
            query={folders}
            what="the folders"
            count={list.length}
            rows={2}
            emptySlot={
              <EmptyState
                iconSlot={<FolderIcon />}
                title="No folders yet"
                description="Make one, or add a directory to the docs directory."
              />
            }
          />
          {list.length > 0 ? (
            <Table>
              <TableCaption className="sr-only">Folders</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Folder</TableHead>
                  <TableHead className="hidden sm:table-cell">Documents</TableHead>
                  <TableHead>Agents</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((folder) => (
                  <FolderRow
                    key={folder.name}
                    folder={folder}
                    writable={writable}
                    onOpen={(kind) => setDialog({ kind, name: folder.name })}
                  />
                ))}
              </TableBody>
            </Table>
          ) : null}
          {open && dialog?.kind === "mcp" ? <McpConfig folder={open} onClose={close} /> : null}
          {open && dialog?.kind === "edit" ? <EditFolder folder={open} onClose={close} /> : null}
          {open && dialog?.kind === "rename" ? (
            <RenameFolder folder={open} onClose={close} />
          ) : null}
          {open && dialog?.kind === "delete" ? (
            <DeleteFolder folder={open} onClose={close} />
          ) : null}
        </div>
      }
    />
  );
}

/** True when a `ragdown_context` floor is at or under what an unrelated prompt scores. */
const scoreTooLow = (minScore: number | undefined, unrelated: number | null | undefined) =>
  typeof minScore === "number" && typeof unrelated === "number" && minScore <= unrelated;

/**
 * The warning about Markdown outside every folder, and under it the files themselves, each with
 * its own delete while the server takes writes: a stray file is otherwise only fixable on disk.
 */
function LooseFiles({ files, writable }: { files: string[]; writable: boolean }) {
  const remove = useDeleteLooseFile();
  const toast = useToast();
  return (
    <div className="flex flex-col gap-2">
      <Alert
        variant="warning"
        title={`${formatCount(files.length, "file")} outside every folder ${files.length === 1 ? "is" : "are"} not indexed`}
        description={`Markdown directly in the docs directory belongs to no folder. Move it into one to index it${writable ? ", or delete it here" : ""}.`}
      />
      <List
        label="Files outside every folder"
        className="rounded-lg border border-foreground/10"
        contentSlot={files.map((file) => (
          <ListItem
            key={file}
            title={file}
            titleClassName="font-mono"
            actionSlot={
              writable ? (
                <ConfirmButton
                  aria-label={`Delete ${file}`}
                  variant="outline"
                  size="icon-xs"
                  disabled={remove.isPending}
                  title={`Delete ${file}?`}
                  description={`${file} is deleted from the docs directory on disk. It was never indexed, so no folder or agent loses anything.`}
                  onConfirm={() =>
                    remove.mutate(file, {
                      onSuccess: () => toast(`Deleted ${file}`, "positive"),
                      onError: (error) => toast(`Could not delete ${file}: ${error.message}`),
                    })
                  }
                  iconSlot={<Trash2 className="text-destructive" />}
                />
              ) : undefined
            }
          />
        ))}
      />
    </div>
  );
}

function FolderRow({
  folder,
  writable,
  onOpen,
}: {
  folder: Folder;
  writable: boolean;
  onOpen: (kind: FolderDialog["kind"]) => void;
}) {
  return (
    <TableRow>
      <TableHead className="h-auto py-2 font-medium">
        <Link
          to="/f/$folder"
          params={{ folder: folder.name }}
          className="hover:underline hover:underline-offset-4"
        >
          {folder.title}
        </Link>
        <code className="block font-normal text-muted-foreground text-xs">{folder.name}</code>
      </TableHead>
      <TableCell className="hidden text-muted-foreground sm:table-cell">
        {formatCount(folder.files, "file")} · {formatCount(folder.chunks, "chunk")}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap gap-1">
          <Badge variant={folder.mcp ? "secondary" : "outline"}>
            {folder.mcp ? "MCP" : "Human-only"}
          </Badge>
          {folder.created_by ? <Badge variant="outline">Made by an agent</Badge> : null}
        </div>
      </TableCell>
      <TableCell>
        <div className="flex justify-end gap-1">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={`Copy MCP config for ${folder.title}`}
            onClick={() => onOpen("mcp")}
            iconSlot={<Copy />}
          />
          {writable ? (
            <>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={`Edit ${folder.title}`}
                onClick={() => onOpen("edit")}
                iconSlot={<Pencil />}
              />
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={`Rename ${folder.name}`}
                onClick={() => onOpen("rename")}
                iconSlot={<FolderPen />}
              />
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={`Delete ${folder.title}`}
                onClick={() => onOpen("delete")}
                iconSlot={<Trash2 className="text-destructive" />}
              />
            </>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  );
}

function AccessCard({ status, loading }: { status: Status | undefined; loading: boolean }) {
  // Read at render: forgetting the token hands the whole app to the token gate, so nothing here
  // needs to redraw after it.
  const [stored] = useState(() => getToken() !== null);

  return (
    <CardLayout
      title="Access"
      description={
        status && !status.auth_required
          ? "This server runs with SECURE_LOCAL_NET=true, so it asks for no token: anyone who can reach it can read the documents."
          : "The server asks for the token set in RAGDOWN_TOKEN. This device keeps it after you enter it once."
      }
      loading={loading}
      contentSlot={
        status?.auth_required ? (
          <PropertyList
            contentSlot={[
              <PropertyRow key="required" label="Token required" value={<YesNo value />} />,
              <PropertyRow
                key="stored"
                label="Stored here"
                value={<YesNo value={stored} />}
                actionSlot={
                  <ConfirmButton
                    variant="outline"
                    size="sm"
                    disabled={!stored}
                    title="Forget the token?"
                    description="This device stops sending it, and asks for it again before it shows anything. Keep a copy: the server cannot show it to you."
                    confirmLabel="Forget"
                    onConfirm={() => {
                      clearToken();
                      requireAuth();
                    }}
                    content="Forget token"
                  />
                }
              />,
            ]}
          />
        ) : null
      }
    />
  );
}

/** What the index is doing now: nothing here is set, so no row names a variable. */
function IndexStatusCard({ status, loading }: { status: Status | undefined; loading: boolean }) {
  const sync = status?.last_sync;
  return (
    <CardLayout
      title="Index status"
      description={status ? `${status.name} ${status.version}` : undefined}
      actionSlot={
        status ? (
          <Badge variant={status.ready ? "secondary" : "outline"}>
            {!status.ready ? "Loading the model" : status.syncing ? "Indexing" : "Ready"}
          </Badge>
        ) : null
      }
      loading={loading}
      contentSlot={
        status ? (
          <PropertyList
            contentSlot={[
              <PropertyRow
                key="indexed"
                label="Indexed"
                value={
                  status.ready
                    ? `${formatCount(status.files ?? 0, "file")} · ${formatCount(status.chunks ?? 0, "chunk")}`
                    : "—"
                }
              />,
              <PropertyRow
                key="sync"
                label="Last sync"
                value={
                  sync ? (
                    <time dateTime={sync.at} title={new Date(sync.at).toLocaleString()}>
                      {formatAgo(Date.parse(sync.at))}
                    </time>
                  ) : (
                    "—"
                  )
                }
                hint={
                  sync
                    ? `${sync.added} added, ${sync.updated} updated, ${sync.removed} removed`
                    : undefined
                }
              />,
              <PropertyRow
                key="role"
                label="Role"
                value={status.role ?? "—"}
                hint={
                  status.role === "reader"
                    ? "Another process owns the index; this one reads it."
                    : "This process owns the index and keeps it in sync."
                }
              />,
            ]}
          />
        ) : null
      }
    />
  );
}

/** How the index is set up: each row names its variable, and says when a saved value overrides it. */
function IndexSettingsCard({ status, loading }: { status: Status | undefined; loading: boolean }) {
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      <CardLayout
        title="Index settings"
        description="What is indexed, with which model, how it is kept in sync, and how agents reach it."
        loading={loading}
        contentSlot={
          status ? (
            <PropertyList
              contentSlot={[
                <PropertyRow
                  key="docs"
                  label="Docs directory"
                  value={
                    <code className="break-all text-xs leading-5">{status.docs_dir ?? "—"}</code>
                  }
                  hint={<Env name="RAGDOWN_DOCS_DIR" />}
                />,
                <PropertyRow
                  key="embedder"
                  label="Embedder"
                  value={status.embedder ?? "—"}
                  hint={
                    <>
                      <Env
                        name="RAGDOWN_EMBEDDER"
                        saved={status.settings.saved.embedder !== undefined}
                      />
                      . A new one rebuilds the index, and wants its own hook minimum score.
                    </>
                  }
                />,
                <PropertyRow
                  key="read-only"
                  label="Read-only"
                  value={status.read_only === undefined ? "—" : <YesNo value={status.read_only} />}
                  hint={
                    <>
                      <Env name="RAGDOWN_READ_ONLY" />. On, the MCP write tools are hidden.
                    </>
                  }
                />,
                <PropertyRow
                  key="watch"
                  label="Watch for changes"
                  value={<YesNo value={status.settings.watch} />}
                  hint={
                    <>
                      <Env name="RAGDOWN_WATCH" saved={status.settings.saved.watch !== undefined} />
                      . Off, the index syncs at start and on <Code>ragdown_reindex</Code> only.
                    </>
                  }
                />,
                <PropertyRow
                  key="query-log"
                  label="Log searches"
                  value={<YesNo value={status.settings.query_log} />}
                  hint={
                    <>
                      <Env
                        name="RAGDOWN_QUERY_LOG"
                        saved={status.settings.saved.query_log !== undefined}
                      />
                      . On, searches and reads are logged in the server's database for the Usage
                      tab.
                    </>
                  }
                />,
                <PropertyRow
                  key="root-mcp"
                  label="Every folder at /mcp"
                  value={<YesNo value={status.settings.root_mcp} />}
                  hint={
                    <>
                      <Env
                        name="RAGDOWN_ROOT_MCP"
                        saved={status.settings.saved.root_mcp !== undefined}
                      />
                      . On, one MCP server covers every folder with MCP on, and agents can make
                      folders.
                    </>
                  }
                  actionSlot={
                    status.settings.root_mcp ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setConnecting(true)}
                        iconSlot={<Copy />}
                        content="Copy MCP config"
                      />
                    ) : null
                  }
                />,
                <PropertyRow
                  key="lan-advertise"
                  label="Advertise on the local network"
                  value={<YesNo value={status.settings.lan_advertise} />}
                  hint={
                    <>
                      <Env
                        name="RAGDOWN_LAN_ADVERTISE"
                        saved={status.settings.saved.lan_advertise !== undefined}
                      />
                      . On, the server announces itself over mDNS, so tools on the same network can
                      find it. <Code>/.well-known/ai-catalog.json</Code> describes its endpoints
                      either way.
                    </>
                  }
                />,
                <PropertyRow
                  key="public-url"
                  label="Public address"
                  value={
                    status.settings.public_url ? (
                      <code className="break-all text-xs leading-5">
                        {status.settings.public_url}
                      </code>
                    ) : (
                      "—"
                    )
                  }
                  hint={
                    <>
                      <Env
                        name="RAGDOWN_PUBLIC_URL"
                        saved={status.settings.saved.public_url !== undefined}
                      />
                      . Where a browser reaches this page: a document an agent writes over MCP is
                      linked to it, for the host to open.
                    </>
                  }
                />,
              ]}
            />
          ) : null
        }
      />
      {connecting ? <RootMcpConfig onClose={() => setConnecting(false)} /> : null}
    </>
  );
}

function HookCard({ status, loading }: { status: Status | undefined; loading: boolean }) {
  const settings = status?.settings;
  const saved = settings?.saved.hook;
  return (
    <CardLayout
      title="Search defaults"
      description={
        <>
          What <Code>ragdown_context</Code> injects before each prompt when the hook passes no
          arguments of its own. A folder can set its own under Folders.
        </>
      }
      loading={loading}
      contentSlot={
        settings ? (
          <PropertyList
            contentSlot={[
              <PropertyRow
                key="top-k"
                label="Sections per prompt"
                value={settings.hook.top_k}
                hint={<Env name="RAGDOWN_HOOK_TOP_K" saved={saved?.top_k !== undefined} />}
              />,
              <PropertyRow
                key="min-score"
                label="Minimum score"
                value={settings.hook.min_score}
                hint={
                  <>
                    <Env name="RAGDOWN_HOOK_MIN_SCORE" saved={saved?.min_score !== undefined} />.
                    Cosine similarity, on the embedder's own scale.
                    {scoreTooLow(settings.hook.min_score, settings.hook.unrelated_score) ? (
                      <span className="text-destructive">
                        {" "}
                        Too low: an unrelated prompt scores up to {settings.hook.unrelated_score} on
                        this embedder, so documents are injected into prompts they have nothing to
                        do with. Leave it unset to use the embedder's own.
                      </span>
                    ) : null}
                  </>
                }
              />,
              <PropertyRow
                key="min-ratio"
                label="Share of the best hit"
                value={settings.hook.min_ratio}
                hint={
                  <>
                    <Env name="RAGDOWN_HOOK_MIN_RATIO" saved={saved?.min_ratio !== undefined} />.
                    The least a hit may score against the best one; 0 turns it off.
                  </>
                }
              />,
              <PropertyRow
                key="max-chars"
                label="Characters per prompt"
                value={settings.hook.max_chars.toLocaleString()}
                hint={<Env name="RAGDOWN_HOOK_MAX_CHARS" saved={saved?.max_chars !== undefined} />}
              />,
              <PropertyRow
                key="text-limit"
                label="Characters per hit"
                value={settings.text_limit.toLocaleString()}
                hint={
                  <>
                    <Env
                      name="RAGDOWN_TEXT_LIMIT"
                      saved={settings.saved.text_limit !== undefined}
                    />
                    . For the search tools' text output.
                  </>
                }
              />,
              <PropertyRow
                key="max-per-document"
                label="Sections per document"
                value={settings.max_per_document || "No cap"}
                hint={
                  <>
                    <Env
                      name="RAGDOWN_MAX_PER_DOCUMENT"
                      saved={settings.saved.max_per_document !== undefined}
                    />
                    . For search and the hook; the rest come from other documents.
                  </>
                }
              />,
              <PropertyRow
                key="follow-links"
                label="Hits that follow links"
                value={settings.follow_links || "Off"}
                hint={
                  <>
                    <Env
                      name="RAGDOWN_FOLLOW_LINKS"
                      saved={settings.saved.follow_links !== undefined}
                    />
                    . The documents their section links come in right after them.
                  </>
                }
              />,
            ]}
          />
        ) : null
      }
    />
  );
}

const YesNo = ({ value }: { value: boolean }) => <span>{value ? "Yes" : "No"}</span>;

/** The variable a setting starts from, and whether a value saved here has taken its place. */
const Env = ({ name, saved = false }: { name: string; saved?: boolean }) =>
  saved ? (
    <>
      Saved here, over <Code>{name}</Code>
    </>
  ) : (
    <Code>{name}</Code>
  );
