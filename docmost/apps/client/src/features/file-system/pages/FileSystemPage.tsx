import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Loader,
  ScrollArea,
  Stack,
  Table,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import {
  IconArrowLeft,
  IconDownload,
  IconRefresh,
} from "@tabler/icons-react";
import {
  fsExportUrl,
  fsListBySpace,
  type FsTreeListItem,
  type FsTreeStatus,
} from "../api/file-system-api";
import { useTreeStatus } from "../hooks/useTreeStatus";
import { FileSystemModal } from "../components/FileSystemModal";
import { UploadModal } from "@/features/upload/components/UploadModal";
import { useGetSpaceBySlugQuery } from "@/features/space/queries/space-query.ts";
import useUserRole from "@/hooks/use-user-role.tsx";
import { useSpaceAbility } from "@/features/space/permissions/use-space-ability.ts";
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from "@/features/space/permissions/permissions.type.ts";

const POLL_INTERVAL_MS = 5_000;

const STATUS_COLOR: Record<string, string> = {
  pending: "gray",
  processing: "blue",
  ready: "green",
  partial: "yellow",
  error: "red",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  processing: "Processing",
  ready: "Ready",
  partial: "Partial",
  error: "Error",
};

const NODE_TYPE_LABEL: Record<string, string> = {
  folder: "Folder",
  page: "Page",
  page_pdf: "Section PDF",
  pdf: "PDF",
};

// ---------------------------------------------------------------------------
// Tree detail view
// ---------------------------------------------------------------------------

function TreeDetailView({
  treeId,
  spaceSlug,
  canUploadFiles,
}: {
  treeId: string;
  spaceSlug: string;
  canUploadFiles: boolean;
}) {
  const treeStatus = useTreeStatus(treeId);
  const [modalOpen, { open: openModal, close: closeModal }] =
    useDisclosure(false);

  if (!treeStatus) {
    return (
      <Group justify="center" mt="xl">
        <Loader size="sm" />
      </Group>
    );
  }

  return (
    <>
      <Stack gap="md">
        <Group>
          <ActionIcon
            component={Link}
            to={`/s/${spaceSlug}/file-systems`}
            variant="default"
            aria-label="Back to list"
          >
            <IconArrowLeft size={16} />
          </ActionIcon>
          <Title order={4} style={{ flex: 1 }}>
            {treeStatus.name}
          </Title>
          <Badge color={STATUS_COLOR[treeStatus.status] ?? "gray"} size="lg">
            {STATUS_LABEL[treeStatus.status] ?? treeStatus.status}
          </Badge>
          <Text size="sm" c="dimmed">
            {treeStatus.nodeCount} node{treeStatus.nodeCount !== 1 ? "s" : ""}
          </Text>
        </Group>

        <Group>
          <Button
            component="a"
            href={fsExportUrl(treeId)}
            download
            leftSection={<IconDownload size={16} />}
            variant="default"
            size="sm"
          >
            Export scaffold
          </Button>
          {canUploadFiles && (
            <Button
              leftSection={<IconRefresh size={16} />}
              variant="default"
              size="sm"
              onClick={openModal}
            >
              Re-ingest
            </Button>
          )}
        </Group>

        <ScrollArea>
          <Table striped highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Error</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {treeStatus.nodes.map((node) => (
                <Table.Tr key={node.id}>
                  <Table.Td>
                    <Text size="sm" style={{ paddingLeft: node.depth * 16 }}>
                      {node.name}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {node.path}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge size="xs" variant="outline" color="gray">
                      {NODE_TYPE_LABEL[node.nodeType] ?? node.nodeType}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Badge
                      size="xs"
                      color={STATUS_COLOR[node.status] ?? "gray"}
                    >
                      {STATUS_LABEL[node.status] ?? node.status}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    {node.errorMessage && (
                      <Text size="xs" c="red">
                        {node.errorMessage}
                      </Text>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </ScrollArea>
      </Stack>

      {canUploadFiles && (
        <FileSystemModal
          opened={modalOpen}
          onClose={closeModal}
          spaceId=""
          mode="reingest"
          treeId={treeId}
          treeName={treeStatus.name}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Tree list view
// ---------------------------------------------------------------------------

function TreeListView({
  spaceId,
  spaceSlug,
  canUploadFiles,
}: {
  spaceId: string;
  spaceSlug: string;
  canUploadFiles: boolean;
}) {
  const [trees, setTrees] = useState<FsTreeListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [uploadOpen, { open: openUpload, close: closeUpload }] =
    useDisclosure(false);
  const [reingestTreeId, setReingestTreeId] = useState<string | null>(null);
  const [reingestTreeName, setReingestTreeName] = useState<string>("");

  const load = async () => {
    try {
      const data = await fsListBySpace(spaceId);
      setTrees(data);
      setLoading(false);
    } catch {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    intervalRef.current = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [spaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Restart polling when a new ingest/reingest completes (modal closes)
  const handleModalClose = () => {
    closeUpload();
    load();
  };

  const handleReingestClose = () => {
    setReingestTreeId(null);
    load();
  };

  if (loading) {
    return (
      <Group justify="center" mt="xl">
        <Loader size="sm" />
      </Group>
    );
  }

  return (
    <>
      <Stack gap="md">
        <Group justify="space-between">
          <Title order={4}>Upload</Title>
          <Group gap="xs">
            <Tooltip label="Refresh" withArrow>
              <ActionIcon
                variant="default"
                size="lg"
                aria-label="Refresh file systems"
                onClick={load}
              >
                <IconRefresh size={16} />
              </ActionIcon>
            </Tooltip>
            {canUploadFiles && (
              <Button
                leftSection={
                  <IconDownload size={16} style={{ rotate: "180deg" }} />
                }
                size="sm"
                onClick={openUpload}
              >
                Upload
              </Button>
            )}
          </Group>
        </Group>

        {trees.length === 0 ? (
          <Text c="dimmed" size="sm">
            No file systems yet.
          </Text>
        ) : (
          <Table striped highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Nodes</Table.Th>
                <Table.Th>Created</Table.Th>
                <Table.Th>Actions</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {trees.map((tree) => (
                <Table.Tr key={tree.treeId}>
                  <Table.Td>
                    <Text
                      component={Link}
                      to={`/s/${spaceSlug}/file-systems/${tree.treeId}`}
                      size="sm"
                      style={{ textDecoration: "none" }}
                      fw={500}
                    >
                      {tree.name}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge
                      color={STATUS_COLOR[tree.status] ?? "gray"}
                      size="sm"
                    >
                      {STATUS_LABEL[tree.status] ?? tree.status}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm">{tree.nodeCount}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm" c="dimmed">
                      {new Date(tree.createdAt).toLocaleDateString()}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs">
                      <Tooltip label="Export scaffold" withArrow>
                        <ActionIcon
                          component="a"
                          href={fsExportUrl(tree.treeId)}
                          download
                          variant="default"
                          size="sm"
                          aria-label="Export"
                        >
                          <IconDownload size={14} />
                        </ActionIcon>
                      </Tooltip>
                      {canUploadFiles && (
                        <Tooltip label="Re-ingest" withArrow>
                          <ActionIcon
                            variant="default"
                            size="sm"
                            aria-label="Re-ingest"
                            onClick={() => {
                              setReingestTreeId(tree.treeId);
                              setReingestTreeName(tree.name);
                            }}
                          >
                            <IconRefresh size={14} />
                          </ActionIcon>
                        </Tooltip>
                      )}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>

      {canUploadFiles && (
        <UploadModal
          opened={uploadOpen}
          onClose={handleModalClose}
          spaceId={spaceId}
        />
      )}

      {canUploadFiles && reingestTreeId && (
        <FileSystemModal
          opened
          onClose={handleReingestClose}
          spaceId={spaceId}
          mode="reingest"
          treeId={reingestTreeId}
          treeName={reingestTreeName}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Page root — routes to list or detail based on :treeId param
// ---------------------------------------------------------------------------

export default function FileSystemPage() {
  const { spaceSlug, treeId } = useParams<{
    spaceSlug: string;
    treeId?: string;
  }>();
  const { data: space } = useGetSpaceBySlugQuery(spaceSlug);
  const { isAdmin } = useUserRole();
  const spaceAbility = useSpaceAbility(space?.membership?.permissions);
  const canUploadFiles =
    isAdmin &&
    spaceAbility.can(SpaceCaslAction.Manage, SpaceCaslSubject.Page);

  if (!space) {
    return (
      <Group justify="center" mt="xl">
        <Loader size="sm" />
      </Group>
    );
  }

  return (
    <Stack gap="md" p="md" style={{ maxWidth: 900, margin: "0 auto" }}>
      {treeId ? (
        <TreeDetailView
          treeId={treeId}
          spaceSlug={spaceSlug!}
          canUploadFiles={canUploadFiles}
        />
      ) : (
        <TreeListView
          spaceId={space.id}
          spaceSlug={spaceSlug!}
          canUploadFiles={canUploadFiles}
        />
      )}
    </Stack>
  );
}
