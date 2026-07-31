export enum NodeType {
  FOLDER = 'folder',
  PAGE_PDF = 'page_pdf',
  PDF = 'pdf',
  PAGE = 'page',
}

export enum NodeStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  READY = 'ready',
  ERROR = 'error',
}

export enum TreeStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  READY = 'ready',
  ERROR = 'error',
  PARTIAL = 'partial',
}

/** In-memory representation of a node parsed from the zip, before DB insert. */
export interface ParsedNode {
  name: string;
  originalFilename: string | null;
  nodeType: NodeType;
  /** Slash-separated materialized path using the stripped name (no [n=N] tag) */
  path: string;
  depth: number;
  position: number;
  /** Explicit order among siblings, extracted from [n=N] filename tag. Null = unordered (sorted last). */
  orderNumber: number | null;
  /** Path of the parent node, null for root-level nodes */
  parentPath: string | null;
  /** Raw PDF bytes — null for folder nodes */
  fileBuffer: Buffer | null;
}

/** Result of zip parsing: all nodes + the nested lookup dictionary. */
export interface ParsedTree {
  nodes: ParsedNode[];
  dict: Record<string, unknown>;
}

/** Payload stored in each BullMQ job on the FILE_SYSTEM_QUEUE. */
export interface FsIngestPdfJobData {
  nodeId: string;
  treeId: string;
  workspaceId: string;
  spaceId: string;
  creatorId: string;
  storageKey: string;
  originalFilename: string;
  nodeType: NodeType;
  /** docmost_page_id of the immediate parent folder — null for root-level folders */
  parentFolderPageId: string | null;
  /** Title to give the Docmost page created by the buildPage pipeline */
  nodeTitle: string;
  /** Existing page to update in place when this job replaces a PDF node. */
  updatePageId?: string;
  /** Existing RAG document to remove after its replacement is fully ready. */
  replaceDocumentId?: string;
}

export interface FsPollRagJobData {
  nodeId: string;
  workspaceId: string;
  documentId: string;
  jobId: string;
}

export interface FsLimits {
  maxZipBytes: number;
  maxUncompressedBytes: number;
  maxNodeCount: number;
  maxDepth: number;
}

export interface IngestResult {
  treeId: string;
  status: TreeStatus;
  nodeCount: number;
}

/** A single node parsed from a re-ingestion scaffold ZIP. */
export interface ScaffoldEntry {
  path: string;
  name: string;
  orderNumber: number | null;
  nodeType: NodeType;
  /**
   * True when the entry carries a [##r] tag — it is a reference to an existing
   * DB node. False for brand-new content that should be added.
   */
  isRef: boolean;
  /** Non-null when entry came from a [##r]-tagged .txt stub containing a known fs_node_id */
  existingNodeId: string | null;
  /** Non-null when entry is a pure Docmost page stub (node_type: page) */
  existingDocmostPageId: string | null;
  /** Non-null only for brand-new PDF entries (never for stubs) */
  fileBuffer: Buffer | null;
  originalFilename: string | null;
  depth: number;
  parentPath: string | null;
}

/** A set of field changes to apply to one existing fs_node row. */
export interface DeltaUpdate {
  nodeId: string;
  name?: string;
  path?: string;
  orderNumber?: number | null;
}

/** Per-attempt timeout for PDF ingest jobs (RAG call is 10 min; 11 min gives headroom). */
export const FS_PDF_JOB_TIMEOUT_MS = 11 * 60 * 1000;

/**
 * How long to wait before the watchdog fires and rolls back an incomplete tree.
 * Chosen to be comfortably longer than the worst-case single-PDF ingest time
 * (3 attempts × 10 min RAG timeout + exponential backoff ≈ 32 min), but short
 * enough that users don't wait forever for a failure notification.
 */
export const FS_TREE_WATCHDOG_DELAY_MS = 20 * 60 * 1000;

/** Job data for the delayed watchdog that rolls back a stalled tree. */
export interface FsWatchdogJobData {
  treeId: string;
  workspaceId: string;
  spaceId: string;
  creatorId: string;
  treeName: string;
}

export interface ReingestResult {
  treeId: string;
  added: number;
  removed: number;
  updated: number;
  replaced: number;
  status: TreeStatus;
  nodeCount: number;
}
