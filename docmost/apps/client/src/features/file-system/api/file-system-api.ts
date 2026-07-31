/**
 * All API calls use fetch() so multipart uploads work without axios
 * intercepting and re-serialising the FormData body.
 * NestJS's TransformHttpResponseInterceptor wraps success bodies as
 * { data, success, status }.
 */
import {
  createUploadPermissionError,
  currentUserCanUploadFiles,
} from "@/lib/upload-permissions.ts";

export interface FsIngestResult {
  treeId: string;
  status: string;
  nodeCount: number;
}

export interface FsReingestResult {
  treeId: string;
  added: number;
  removed: number;
  updated: number;
  replaced: number;
  status: string;
  nodeCount: number;
}

export interface FsNodeStatus {
  id: string;
  name: string;
  nodeType: "folder" | "page" | "page_pdf" | "pdf";
  path: string;
  depth: number;
  status: "pending" | "processing" | "ready" | "error";
  errorMessage: string | null;
  docmostPageId: string | null;
  ragDocumentId: string | null;
}

export interface FsTreeStatus {
  treeId: string;
  name: string;
  status: "pending" | "processing" | "ready" | "partial" | "error";
  nodeCount: number;
  scaffoldVersion: string | null;
  nodes: FsNodeStatus[];
}

export interface FsTreeListItem {
  treeId: string;
  name: string;
  status: "pending" | "processing" | "ready" | "partial" | "error";
  nodeCount: number;
  createdAt: string;
}

async function unwrap<T>(res: Response): Promise<T> {
  const json = await res.json();
  if (!res.ok) throw new Error(json.message ?? `HTTP ${res.status}`);
  return (json.data ?? json) as T;
}

export async function fsIngest(
  zipFile: File,
  spaceId: string,
  name?: string,
): Promise<FsIngestResult> {
  if (!currentUserCanUploadFiles()) {
    throw createUploadPermissionError();
  }

  const form = new FormData();
  form.append("file", zipFile, zipFile.name);
  form.append("spaceId", spaceId);
  if (name?.trim()) form.append("name", name.trim());

  const res = await fetch("/api/file-system/ingest", {
    method: "POST",
    body: form,
    credentials: "include",
  });
  return unwrap<FsIngestResult>(res);
}

export async function fsReingest(
  zipFile: File,
  treeId: string,
): Promise<FsReingestResult> {
  if (!currentUserCanUploadFiles()) {
    throw createUploadPermissionError();
  }

  const form = new FormData();
  form.append("file", zipFile, zipFile.name);

  const res = await fetch(`/api/file-system/${treeId}/reingest`, {
    method: "POST",
    body: form,
    credentials: "include",
  });
  return unwrap<FsReingestResult>(res);
}

export async function fsGetTreeStatus(treeId: string): Promise<FsTreeStatus> {
  const res = await fetch(`/api/file-system/${treeId}/status`, {
    credentials: "include",
  });
  return unwrap<FsTreeStatus>(res);
}

export async function fsListBySpace(spaceId: string): Promise<FsTreeListItem[]> {
  const res = await fetch(`/api/file-system/space/${spaceId}`, {
    credentials: "include",
  });
  return unwrap<FsTreeListItem[]>(res);
}

export function fsExportUrl(treeId: string): string {
  return `/api/file-system/${treeId}/export`;
}
