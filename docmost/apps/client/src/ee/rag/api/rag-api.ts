import api from "@/lib/api-client.ts";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface UploadPdfParams {
  file: File;
  spaceId: string;
  title?: string;
  buildPage?: boolean;
  parentPageId?: string;
}

export interface UploadPdfResponse {
  jobId: string;
  documentId: string;
}

export interface BatchUploadPdfParams {
  files: File[];
  spaceId: string;
  buildPage?: boolean;
  parentPageId?: string;
}

export interface BatchUploadItem {
  filename: string;
  status: "queued" | "rejected";
  document_id: string | null;
  job_id: string | null;
  error: string | null;
}

export interface BatchUploadPdfResponse {
  batch_id: string;
  accepted: number;
  rejected: number;
  items: BatchUploadItem[];
}

export interface JobStatusResponse {
  job_id: string;
  document_id: string;
  status: "queued" | "running" | "done" | "failed";
  error: string | null;
  attempt_count?: number | null;
  next_retry_at?: string | null;
}

// ── Single-file upload (base64 JSON — existing path) ─────────────────────────

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function uploadPdf(params: UploadPdfParams): Promise<UploadPdfResponse> {
  const fileBase64 = await fileToBase64(params.file);
  const res = await api.post<UploadPdfResponse>("/rag/upload", {
    filename: params.file.name,
    fileBase64,
    spaceId: params.spaceId,
    title: params.title,
    buildPage: params.buildPage ?? false,
    parentPageId: params.parentPageId,
  });
  return res.data;
}

// ── Batch upload (real multipart FormData — no base64 overhead) ───────────────

/**
 * Upload multiple PDFs using a single multipart/form-data request.
 *
 * We use fetch() directly instead of the axios instance because axios's
 * default transformRequest sees Content-Type: application/json (its POST
 * default) and converts FormData to JSON via FormDataToJSON() before the
 * header override can take effect. fetch() has no transformation layer and
 * lets the browser set Content-Type: multipart/form-data with the correct
 * boundary automatically.
 */
export async function uploadPdfBatch(
  params: BatchUploadPdfParams,
): Promise<BatchUploadPdfResponse> {
  const form = new FormData();

  for (const file of params.files) {
    form.append("files", file, file.name);
  }

  form.append("spaceId", params.spaceId);
  if (params.buildPage) form.append("buildPage", "true");
  if (params.parentPageId) form.append("parentPageId", params.parentPageId);

  // credentials: "include" forwards the session cookie the same way axios does
  const response = await fetch("/api/rag/upload/batch", {
    method: "POST",
    body: form,
    credentials: "include",
  });

  // NestJS wraps success responses as { data, success, status }
  const json = await response.json();

  if (!response.ok) {
    throw new Error(json.message ?? "Batch upload failed");
  }

  return json.data as BatchUploadPdfResponse;
}

// ── Job status polling ────────────────────────────────────────────────────────

export async function getJobStatus(jobId: string): Promise<JobStatusResponse> {
  const res = await api.get<JobStatusResponse>(`/rag/status/${jobId}`);
  return res.data;
}
