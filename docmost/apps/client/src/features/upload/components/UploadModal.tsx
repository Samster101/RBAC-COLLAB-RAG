import { useRef, useState } from "react";
import { Alert, Button, Modal, Stack, Text } from "@mantine/core";
import { IconAlertCircle, IconUpload } from "@tabler/icons-react";
import { PdfUploadModal } from "@/features/rag/components/PdfUploadModal";
import { FileSystemModal } from "@/features/file-system/components/FileSystemModal";

interface UploadModalProps {
  opened: boolean;
  onClose: () => void;
  spaceId: string;
}

type UploadType = "pdf" | "zip" | null;

export function UploadModal({ opened, onClose, spaceId }: UploadModalProps) {
  const [uploadType, setUploadType] = useState<UploadType>(null);
  const [pdfFiles, setPdfFiles] = useState<File[]>([]);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function handleClose() {
    setUploadType(null);
    setPdfFiles([]);
    setZipFile(null);
    setError(null);
    onClose();
  }

  function handleFilesChosen(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (files.length === 0) return;

    const pdfs = files.filter((file) =>
      file.name.toLowerCase().endsWith(".pdf"),
    );
    const zips = files.filter((file) =>
      file.name.toLowerCase().endsWith(".zip"),
    );

    if (pdfs.length + zips.length !== files.length) {
      setError("Only PDF or ZIP files can be uploaded.");
      return;
    }

    if (pdfs.length > 0 && zips.length > 0) {
      setError(
        "PDF and ZIP files cannot be mixed in one upload session. Choose only PDFs or one ZIP file.",
      );
      return;
    }

    if (zips.length > 1) {
      setError("Only one ZIP file can be uploaded per session.");
      return;
    }

    setError(null);
    if (zips.length === 1) {
      setZipFile(zips[0]);
      setUploadType("zip");
      return;
    }

    setPdfFiles(pdfs);
    setUploadType("pdf");
  }

  return (
    <>
      <Modal
        opened={opened && uploadType === null}
        onClose={handleClose}
        title="Upload"
        size="lg"
      >
        <Stack gap="md">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.zip,application/pdf,application/zip"
            multiple
            style={{ display: "none" }}
            onChange={handleFilesChosen}
          />

          <Text size="sm" c="dimmed">
            Choose one ZIP file or one or more PDFs. PDF and ZIP files cannot be
            mixed in the same upload session.
          </Text>

          <Button
            leftSection={<IconUpload size={16} />}
            variant="default"
            fullWidth
            onClick={() => fileInputRef.current?.click()}
          >
            Choose files
          </Button>

          {error && (
            <Alert color="red" icon={<IconAlertCircle size={16} />}>
              {error}
            </Alert>
          )}
        </Stack>
      </Modal>

      {uploadType === "pdf" && (
        <PdfUploadModal
          opened={opened}
          onClose={handleClose}
          spaceId={spaceId}
          initialFiles={pdfFiles}
        />
      )}

      {uploadType === "zip" && (
        <FileSystemModal
          opened={opened}
          onClose={handleClose}
          spaceId={spaceId}
          mode="ingest"
          initialZipFile={zipFile}
        />
      )}
    </>
  );
}
