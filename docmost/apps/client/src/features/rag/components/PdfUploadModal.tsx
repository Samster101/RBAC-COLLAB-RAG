import { useEffect, useMemo, useRef, useState } from "react";
import {
  Modal,
  Button,
  Group,
  Text,
  Stack,
  Switch,
  Alert,
  Badge,
  ActionIcon,
  ScrollArea,
  Progress,
} from "@mantine/core";
import {
  IconUpload,
  IconFile,
  IconCheck,
  IconX,
  IconAlertCircle,
  IconCloudUpload,
} from "@tabler/icons-react";
import { uploadPdfBatch, type BatchUploadItem } from "../api/rag-api";
import { useJobStatuses } from "../hooks/useJobStatus";

interface PdfUploadModalProps {
  opened: boolean;
  onClose: () => void;
  spaceId: string;
  initialFiles?: File[];
}

type Phase = "select" | "uploading" | "processing" | "done";

interface SelectedFile {
  id: string;
  file: File;
}

const STATUS_COLOR: Record<string, string> = {
  queued: "gray",
  running: "blue",
  done: "green",
  failed: "red",
  rejected: "orange",
};

const STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  running: "Processing…",
  done: "Ready",
  failed: "Failed",
  rejected: "Rejected",
};

export function PdfUploadModal({
  opened,
  onClose,
  spaceId,
  initialFiles = [],
}: PdfUploadModalProps) {
  const [selectedFiles, setSelectedFiles] = useState<SelectedFile[]>(() =>
    initialFiles.map((file) => ({
      id: `${file.name}-${file.size}-${Date.now()}-${Math.random()}`,
      file,
    })),
  );
  const [buildPage, setBuildPage] = useState(true);
  const [phase, setPhase] = useState<Phase>("select");
  const [batchItems, setBatchItems] = useState<BatchUploadItem[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeJobIds = useMemo(
    () =>
      batchItems
        .filter((item) => item.status === "queued" && item.job_id)
        .map((item) => item.job_id as string),
    [batchItems],
  );

  const jobStatuses = useJobStatuses(
    phase === "processing" || phase === "done" ? activeJobIds : [],
  );

  function handleClose() {
    setSelectedFiles([]);
    setPhase("select");
    setBatchItems([]);
    setUploadError(null);
    onClose();
  }

  function handleFilesChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    const pdfs = picked.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (pdfs.length !== picked.length) {
      setUploadError(
        "This upload session is locked to PDFs. ZIP and other file types are not allowed.",
      );
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setUploadError(null);
    const newEntries: SelectedFile[] = pdfs.map((f) => ({
      id: `${f.name}-${f.size}-${Date.now()}-${Math.random()}`,
      file: f,
    }));
    setSelectedFiles((prev) => [...prev, ...newEntries]);
    // Reset input so the same file can be re-added after removal
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function removeFile(id: string) {
    setSelectedFiles((prev) => prev.filter((entry) => entry.id !== id));
  }

  async function handleUpload() {
    if (selectedFiles.length === 0) return;
    setPhase("uploading");
    setUploadError(null);
    try {
      const result = await uploadPdfBatch({
        files: selectedFiles.map((e) => e.file),
        spaceId,
        buildPage,
      });
      setBatchItems(result.items);
      setPhase(result.accepted > 0 ? "processing" : "done");
    } catch (err: unknown) {
      setUploadError(err instanceof Error ? err.message : "Upload failed");
      setPhase("select");
    }
  }

  // Derive processing summary
  const allJobIds = batchItems
    .filter((i) => i.job_id)
    .map((i) => i.job_id as string);
  const allDone =
    allJobIds.length > 0 &&
    allJobIds.every((id) => {
      const s = jobStatuses[id]?.status;
      return s === "done" || s === "failed";
    });
  const doneCount = allJobIds.filter(
    (id) => jobStatuses[id]?.status === "done",
  ).length;
  const failedCount = allJobIds.filter(
    (id) => jobStatuses[id]?.status === "failed",
  ).length;
  const rejectedCount = batchItems.filter(
    (i) => i.status === "rejected",
  ).length;

  useEffect(() => {
    if (phase === "processing" && allDone && allJobIds.length > 0) {
      setPhase("done");
    }
  }, [allDone, allJobIds.length, phase]);

  const progressPct =
    allJobIds.length === 0
      ? 0
      : Math.round(((doneCount + failedCount) / allJobIds.length) * 100);

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      title="Upload PDFs to RAG"
      size="lg"
    >
      <Stack gap="md">
        {/* ── Select phase ── */}
        {phase === "select" && (
          <>
            {/* Hidden native file input */}
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf"
              multiple
              style={{ display: "none" }}
              onChange={handleFilesChosen}
            />

            <Button
              leftSection={<IconUpload size={16} />}
              variant="default"
              fullWidth
              onClick={() => fileInputRef.current?.click()}
            >
              Choose PDF files
            </Button>

            {uploadError && (
              <Alert color="red" icon={<IconAlertCircle size={16} />}>
                {uploadError}
              </Alert>
            )}

            {/* Selected file list */}
            {selectedFiles.length > 0 && (
              <ScrollArea.Autosize mah={240}>
                <Stack gap={6}>
                  {selectedFiles.map((entry) => (
                    <Group
                      key={entry.id}
                      justify="space-between"
                      wrap="nowrap"
                      style={{
                        padding: "6px 10px",
                        borderRadius: 6,
                        background: "var(--mantine-color-default-hover)",
                      }}
                    >
                      <Group
                        gap="xs"
                        wrap="nowrap"
                        style={{ overflow: "hidden" }}
                      >
                        <IconFile size={16} style={{ flexShrink: 0 }} />
                        <Text size="sm" truncate="end">
                          {entry.file.name}
                        </Text>
                        <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
                          {(entry.file.size / 1024 / 1024).toFixed(1)} MB
                        </Text>
                      </Group>
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        size="sm"
                        onClick={() => removeFile(entry.id)}
                        aria-label={`Remove ${entry.file.name}`}
                      >
                        <IconX size={14} />
                      </ActionIcon>
                    </Group>
                  ))}
                </Stack>
              </ScrollArea.Autosize>
            )}

            <Switch
              label="Create pages from PDFs (uses AI)"
              description="Each PDF will be converted to a wiki page in this space"
              checked={buildPage}
              onChange={(e) => setBuildPage(e.currentTarget.checked)}
            />

            <Group justify="flex-end">
              <Button variant="default" onClick={handleClose}>
                Cancel
              </Button>
              <Button
                leftSection={<IconCloudUpload size={16} />}
                onClick={handleUpload}
                disabled={selectedFiles.length === 0}
              >
                Upload{" "}
                {selectedFiles.length > 0
                  ? `${selectedFiles.length} file${selectedFiles.length === 1 ? "" : "s"}`
                  : ""}
              </Button>
            </Group>
          </>
        )}

        {/* ── Uploading phase ── */}
        {phase === "uploading" && (
          <Text size="sm" c="dimmed">
            Uploading files…
          </Text>
        )}

        {/* ── Processing / Done phase ── */}
        {(phase === "processing" || phase === "done") && (
          <>
            {phase === "processing" && (
              <Progress value={progressPct} animated size="sm" />
            )}

            <ScrollArea.Autosize mah={300}>
              <Stack gap={6}>
                {batchItems.map((item, i) => {
                  const jobStatus = item.job_id
                    ? jobStatuses[item.job_id]
                    : null;
                  const displayStatus =
                    item.status === "rejected"
                      ? "rejected"
                      : (jobStatus?.status ?? "queued");
                  const errorText = item.error ?? jobStatus?.error;

                  return (
                    <Group
                      key={i}
                      justify="space-between"
                      wrap="nowrap"
                      style={{
                        padding: "6px 10px",
                        borderRadius: 6,
                        background: "var(--mantine-color-default-hover)",
                      }}
                    >
                      <Group
                        gap="xs"
                        wrap="nowrap"
                        style={{ overflow: "hidden" }}
                      >
                        <IconFile size={16} style={{ flexShrink: 0 }} />
                        <Stack gap={0} style={{ overflow: "hidden" }}>
                          <Text size="sm" truncate="end">
                            {item.filename}
                          </Text>
                          {errorText && (
                            <Text size="xs" c="red" truncate="end">
                              {errorText}
                            </Text>
                          )}
                        </Stack>
                      </Group>
                      <Badge
                        color={STATUS_COLOR[displayStatus]}
                        style={{ flexShrink: 0 }}
                      >
                        {STATUS_LABEL[displayStatus] ?? displayStatus}
                      </Badge>
                    </Group>
                  );
                })}
              </Stack>
            </ScrollArea.Autosize>

            {phase === "done" && (
              <Alert
                color={
                  failedCount > 0 || rejectedCount > 0 ? "yellow" : "green"
                }
                icon={
                  failedCount > 0 || rejectedCount > 0 ? (
                    <IconAlertCircle size={16} />
                  ) : (
                    <IconCheck size={16} />
                  )
                }
              >
                {doneCount} ingested successfully
                {failedCount > 0 ? `, ${failedCount} failed` : ""}
                {rejectedCount > 0 ? `, ${rejectedCount} rejected` : ""}
                {buildPage && doneCount > 0
                  ? ". Pages are being created in this space."
                  : ""}
              </Alert>
            )}

            <Group justify="flex-end">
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
