import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Group,
  Modal,
  Progress,
  ScrollArea,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconCheck,
  IconDownload,
  IconFile,
  IconInfoCircle,
  IconUpload,
} from "@tabler/icons-react";
import {
  fsExportUrl,
  fsIngest,
  fsReingest,
  type FsReingestResult,
} from "../api/file-system-api";
import { useTreeStatus } from "../hooks/useTreeStatus";

interface FileSystemModalProps {
  opened: boolean;
  onClose: () => void;
  spaceId: string;
  /** "ingest" for a new tree, "reingest" to update an existing one */
  mode: "ingest" | "reingest";
  /** Required when mode === "reingest" */
  treeId?: string;
  treeName?: string;
  initialZipFile?: File | null;
}

type Phase = "select" | "uploading" | "polling" | "done";

const NODE_TYPE_LABEL: Record<string, string> = {
  folder: "Folder",
  page: "Page",
  page_pdf: "Section PDF",
  pdf: "PDF",
};

const STATUS_COLOR: Record<string, string> = {
  pending: "gray",
  processing: "blue",
  ready: "green",
  error: "red",
  partial: "yellow",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  processing: "Processing…",
  ready: "Ready",
  error: "Error",
  partial: "Partial",
};

export function FileSystemModal({
  opened,
  onClose,
  spaceId,
  mode,
  treeId: initialTreeId,
  treeName,
  initialZipFile,
}: FileSystemModalProps) {
  const [phase, setPhase] = useState<Phase>("select");
  const [activeTtreeId, setActiveTtreeId] = useState<string | null>(
    initialTreeId ?? null,
  );
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | string[] | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // undefined = no file chosen yet; null = file has no _scaffold_version; string = version read
  const [zipScaffoldVersion, setZipScaffoldVersion] = useState<
    string | null | undefined
  >(undefined);
  const [reingestResult, setReingestResult] = useState<FsReingestResult | null>(
    null,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  // In reingest mode always poll from the start so we have scaffoldVersion by the time the user picks a file.
  const treeStatus = useTreeStatus(
    phase === "polling" ||
      phase === "done" ||
      (mode === "reingest" && activeTtreeId)
      ? activeTtreeId
      : null,
  );

  // Re-run version comparison whenever treeStatus or the selected file changes.
  // Checking `zipScaffoldVersion` (not `treeStatus.scaffoldVersion`) mirrors the
  // backend gate: if the ZIP carries a version it must match; if the ZIP has no
  // version we can't verify and just warn.
  useEffect(() => {
    if (mode !== "reingest") return;
    if (zipScaffoldVersion === undefined) return; // no file chosen yet
    if (!treeStatus) return; // status not loaded yet

    if (!zipScaffoldVersion) {
      // ZIP has no _scaffold_version — might be a plain ZIP, not a scaffold
      setWarning(
        "This ZIP does not contain a scaffold version marker. Make sure you are uploading a ZIP that was exported from this file system.",
      );
      setError(null);
    } else if (zipScaffoldVersion !== treeStatus.scaffoldVersion) {
      // ZIP version doesn't match the tree's current version
      setError(
        treeStatus.scaffoldVersion
          ? "This scaffold is outdated — the file system has changed since it was exported. Please export a fresh scaffold, re-apply your edits, then upload again."
          : "This scaffold does not belong to this file system. Export a scaffold from this tree before making changes.",
      );
      setWarning(null);
    } else {
      // Versions match — clear any stale version error/warning
      setError(null);
      setWarning(null);
    }
  }, [treeStatus, zipScaffoldVersion, mode]);

  // Auto-advance to done when tree reaches a terminal status
  if (
    phase === "polling" &&
    treeStatus &&
    (treeStatus.status === "ready" ||
      treeStatus.status === "partial" ||
      treeStatus.status === "error")
  ) {
    setPhase("done");
  }

  function handleClose() {
    setPhase("select");
    setZipFile(null);
    setName("");
    setError(null);
    setWarning(null);
    setZipScaffoldVersion(undefined);
    setReingestResult(null);
    setActiveTtreeId(initialTreeId ?? null);
    onClose();
  }

  function validateScaffoldContents(zip: import("jszip")): string[] {
    const STRIP_TAGS_RE = /\[(?:n=\d+|##r|[^\]]*)\]\s*/gi;
    const stripTags = (s: string) => s.replace(STRIP_TAGS_RE, "").trim();
    const isRef = (s: string) => /\[##r[,\]]/i.test(s);

    const dirPaths = new Set<string>();
    const filePaths: string[] = [];

    for (const [entryPath, entry] of Object.entries(zip.files)) {
      if (isIgnoredZipEntry(entryPath)) continue;
      if (entry.dir) {
        dirPaths.add(entryPath.replace(/\/$/, ""));
      } else {
        filePaths.push(entryPath);
      }
    }

    const errs: string[] = [];

    // Rule 1: .txt stubs must carry [##r] — anything else is unrecognised
    for (const fp of filePaths) {
      const basename = fp.split("/").pop() ?? "";
      if (
        basename === "_scaffold_version" ||
        basename.toLowerCase() === "contents.txt"
      )
        continue;
      if (basename.toLowerCase().endsWith(".txt") && !isRef(basename)) {
        errs.push(
          `"${basename}" is not a valid stub — .txt files must carry a [##r] tag to reference an existing node.`,
        );
      }
    }

    // Rule 2: every NEW folder (no [##r] in its own name) must contain a
    // section PDF whose stripped name matches the stripped folder name
    for (const dirPath of dirPaths) {
      const dirBasename = dirPath.split("/").pop() ?? "";
      if (isRef(dirBasename)) continue; // existing folder — no section PDF required

      const strippedFolder = stripTags(dirBasename);
      if (!strippedFolder) continue;

      const hasSectionPdf = filePaths.some((fp) => {
        const parts = fp.split("/");
        const fileBasename = parts.pop() ?? "";
        const fileDir = parts.join("/");
        if (!fileBasename.toLowerCase().endsWith(".pdf")) return false;
        if (fileDir !== dirPath) return false;
        const strippedPdf = stripTags(fileBasename.replace(/\.pdf$/i, ""));
        return strippedPdf.toLowerCase() === strippedFolder.toLowerCase();
      });

      if (!hasSectionPdf) {
        errs.push(
          `New folder "${strippedFolder}" is missing a section PDF. Add a PDF named "${strippedFolder}.pdf" inside it.`,
        );
      }
    }

    return errs;
  }

  function isIgnoredZipEntry(entryPath: string): boolean {
    return entryPath
      .split("/")
      .filter(Boolean)
      .some((seg) => {
        const lower = seg.toLowerCase();
        return (
          seg === "__MACOSX" ||
          lower === ".ds_store" ||
          lower === "thumbs.db" ||
          seg.startsWith("._") ||
          seg.startsWith(".__")
        );
      });
  }

  async function handleFileChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (!file) return;

    await selectZipFile(file);
  }

  async function selectZipFile(file: File) {
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError(
        "This upload session is locked to one ZIP file. PDFs and other file types are not allowed.",
      );
      return;
    }

    setZipFile(file);
    setError(null);
    setWarning(null);
    setZipScaffoldVersion(undefined);

    if (!name && mode === "ingest") {
      setName(file.name.replace(/\.zip$/i, ""));
    }

    try {
      const { default: JSZip } = await import("jszip");
      const zip = await JSZip.loadAsync(file);

      // Reject unsupported file types (applies to all ZIPs, scaffold or not)
      const invalidFiles: string[] = [];
      for (const [entryPath, entry] of Object.entries(zip.files)) {
        if (isIgnoredZipEntry(entryPath)) continue;
        if (entry.dir) continue;
        const basename = entryPath.split("/").pop() ?? "";
        if (basename === "_scaffold_version") continue;
        const ext = basename.includes(".")
          ? basename.split(".").pop()?.toLowerCase()
          : "";
        if (ext !== "txt" && ext !== "pdf") {
          invalidFiles.push(basename);
        }
      }
      if (invalidFiles.length > 0) {
        setError(
          `ZIP contains unsupported files: ${invalidFiles.slice(0, 3).join(", ")}${invalidFiles.length > 3 ? ` and ${invalidFiles.length - 3} more` : ""}. Only folders, .txt stubs, and .pdf files are allowed.`,
        );
        return;
      }

      // Read scaffold version marker
      const versionEntry = zip.file("_scaffold_version");
      const detectedVersion = versionEntry
        ? (await versionEntry.async("string")).trim() || null
        : null;

      setZipScaffoldVersion(detectedVersion);

      // Scaffold-specific structural rules
      if (detectedVersion) {
        const structureErrors = validateScaffoldContents(zip);
        if (structureErrors.length > 0) {
          setError(structureErrors);
          return;
        }
      }

      if (mode !== "reingest" && detectedVersion) {
        setWarning(
          "This file is a scaffold export. If it was originally exported from a file system in this workspace it will be re-ingested there automatically; otherwise the upload will be rejected.",
        );
      }
    } catch {
      // ZIP parse failure — server will handle it
    }
  }

  useEffect(() => {
    if (!opened || !initialZipFile) return;
    void selectZipFile(initialZipFile);
  }, [opened, initialZipFile]);

  async function handleUpload() {
    if (!zipFile) return;
    setPhase("uploading");
    setError(null);

    try {
      if (mode === "ingest") {
        const result = await fsIngest(zipFile, spaceId, name || undefined);
        setActiveTtreeId(result.treeId);
        setPhase("polling");
      } else {
        const result = await fsReingest(zipFile, initialTreeId!);
        setReingestResult(result);
        setActiveTtreeId(result.treeId);
        // If new PDFs are processing, poll; otherwise go straight to done
        if (result.status === "processing" || result.status === "pending") {
          setPhase("polling");
        } else {
          setPhase("done");
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Upload failed");
      setPhase("select");
    }
  }

  // Derived progress values from polled status
  const nodes = treeStatus?.nodes ?? [];
  const pdfNodes = nodes.filter((n) => n.nodeType === "pdf" || n.nodeType === "page_pdf");
  const readyCount = pdfNodes.filter((n) => n.status === "ready").length;
  const errorCount = pdfNodes.filter((n) => n.status === "error").length;
  const progressPct =
    pdfNodes.length === 0
      ? 0
      : Math.round(
          (pdfNodes.filter((n) => n.status === "ready" || n.status === "error")
            .length /
            pdfNodes.length) *
            100,
        );

  const modalTitle =
    mode === "ingest"
      ? "Upload File System ZIP"
      : `Re-ingest${treeName ? ` — ${treeName}` : ""}`;

  return (
    <Modal opened={opened} onClose={handleClose} title={modalTitle} size="lg">
      <Stack gap="md">
        {/* ── Select phase ── */}
        {phase === "select" && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              style={{ display: "none" }}
              onChange={handleFileChosen}
            />

            <Button
              leftSection={<IconUpload size={16} />}
              variant="default"
              fullWidth
              onClick={() => fileInputRef.current?.click()}
            >
              {zipFile ? zipFile.name : "Choose ZIP file"}
            </Button>

            {zipFile && (
              <Text size="xs" c="dimmed">
                {(zipFile.size / 1024 / 1024).toFixed(1)} MB selected
              </Text>
            )}

            {mode === "ingest" && (
              <TextInput
                label="Name"
                description="Display name for this file system (defaults to ZIP filename)"
                placeholder="e.g. Training Materials"
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
              />
            )}

            {mode === "reingest" && (
              <Text size="sm" c="dimmed">
                Upload the modified scaffold ZIP. Existing stubs will be diffed
                against the stored tree — new PDFs will be ingested, removed
                stubs will be soft-deleted, and re-ordered folders will be
                reflected in the sidebar.
              </Text>
            )}

            {warning && !error && (
              <Alert color="yellow" icon={<IconInfoCircle size={16} />}>
                {warning}
              </Alert>
            )}

            {error && (
              <Alert color="red" icon={<IconAlertCircle size={16} />}>
                {Array.isArray(error) ? (
                  <Stack gap={4}>
                    {error.map((msg, i) => (
                      <Text key={i} size="sm">
                        {msg}
                      </Text>
                    ))}
                  </Stack>
                ) : (
                  error
                )}
              </Alert>
            )}

            <Group justify="flex-end">
              <Button variant="default" onClick={handleClose}>
                Cancel
              </Button>
              <Button
                leftSection={<IconUpload size={16} />}
                onClick={handleUpload}
                disabled={!zipFile || !!error}
              >
                {mode === "ingest" ? "Upload" : "Re-ingest"}
              </Button>
            </Group>
          </>
        )}

        {/* ── Uploading phase ── */}
        {phase === "uploading" && (
          <Text size="sm" c="dimmed">
            Uploading{mode === "reingest" ? " and diffing" : ""}…
          </Text>
        )}

        {/* ── Polling / Done phase ── */}
        {(phase === "polling" || phase === "done") && (
          <>
            {/* Reingest delta summary */}
            {reingestResult && (
              <Group gap="xs" wrap="wrap">
                {reingestResult.added > 0 && (
                  <Badge color="green">+{reingestResult.added} added</Badge>
                )}
                {reingestResult.removed > 0 && (
                  <Badge color="red">−{reingestResult.removed} removed</Badge>
                )}
                {reingestResult.updated > 0 && (
                  <Badge color="blue">~{reingestResult.updated} updated</Badge>
                )}
                {reingestResult.replaced > 0 && (
                  <Badge color="orange">
                    ↺{reingestResult.replaced} replaced
                  </Badge>
                )}
                {reingestResult.added === 0 &&
                  reingestResult.removed === 0 &&
                  reingestResult.updated === 0 &&
                  reingestResult.replaced === 0 && (
                    <Badge color="gray">No changes detected</Badge>
                  )}
              </Group>
            )}

            {/* Progress bar while polling */}
            {phase === "polling" && pdfNodes.length > 0 && (
              <Progress value={progressPct} animated size="sm" />
            )}

            {/* Node list */}
            {nodes.length > 0 && (
              <ScrollArea.Autosize mah={300}>
                <Stack gap={4}>
                  {nodes.map((node) => (
                    <Group
                      key={node.id}
                      justify="space-between"
                      wrap="nowrap"
                      style={{
                        padding: "5px 10px",
                        borderRadius: 6,
                        background: "var(--mantine-color-default-hover)",
                      }}
                    >
                      <Group
                        gap="xs"
                        wrap="nowrap"
                        style={{ overflow: "hidden" }}
                      >
                        <IconFile size={14} style={{ flexShrink: 0 }} />
                        <Stack gap={0} style={{ overflow: "hidden" }}>
                          <Text size="sm" truncate="end">
                            {"  ".repeat(node.depth)}
                            {node.name}
                          </Text>
                          {node.errorMessage && (
                            <Text size="xs" c="red" truncate="end">
                              {node.errorMessage}
                            </Text>
                          )}
                        </Stack>
                      </Group>
                      <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
                        <Badge size="xs" color="gray" variant="outline">
                          {NODE_TYPE_LABEL[node.nodeType] ?? node.nodeType}
                        </Badge>
                        <Badge
                          size="xs"
                          color={STATUS_COLOR[node.status] ?? "gray"}
                        >
                          {STATUS_LABEL[node.status] ?? node.status}
                        </Badge>
                      </Group>
                    </Group>
                  ))}
                </Stack>
              </ScrollArea.Autosize>
            )}

            {/* Final summary */}
            {phase === "done" && treeStatus && (
              <Alert
                color={
                  treeStatus.status === "ready"
                    ? "green"
                    : treeStatus.status === "partial"
                      ? "yellow"
                      : "red"
                }
                icon={
                  treeStatus.status === "ready" ? (
                    <IconCheck size={16} />
                  ) : (
                    <IconAlertCircle size={16} />
                  )
                }
              >
                {readyCount} of {pdfNodes.length} PDF
                {pdfNodes.length !== 1 ? "s" : ""} ready
                {errorCount > 0 ? `, ${errorCount} failed` : ""}
              </Alert>
            )}

            <Group justify="flex-end">
              {activeTtreeId && (
                <Button
                  component="a"
                  href={fsExportUrl(activeTtreeId)}
                  download
                  leftSection={<IconDownload size={16} />}
                  variant="default"
                >
                  Export scaffold
                </Button>
              )}
              <Button
                variant={phase === "done" ? "filled" : "default"}
                onClick={handleClose}
              >
                Close
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </Modal>
  );
}
