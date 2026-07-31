import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as yauzl from 'yauzl';
import * as path from 'path';
import { Readable } from 'stream';
import { NodeType, ScaffoldEntry } from '../types/file-system.types';
import { extractRefTag } from '../utils/ref-tag.utils';
import { extractOrderTag } from '../utils/order-tag.utils';

export interface ParseResult {
  entries: ScaffoldEntry[];
  scaffoldVersion: string | null;
}

const STUB_FIELD_RE = /^([\w_]+):\s*(.+)$/;
const SKIP_PREFIXES = ['__MACOSX/', '.'];
const SCAFFOLD_METADATA_FILES = new Set(['_scaffold_version', 'contents.txt']);

interface RawEntry {
  rawPath: string;
  fileBuffer: Buffer | null;
  isDir: boolean;
}

/**
 * Parses a re-ingestion scaffold ZIP (produced by the export endpoint, then
 * optionally modified by the user).  Entries can be:
 *   - directory entries  → folder ScaffoldEntry
 *   - .txt stub files    → existing-node reference (contains fs_node_id)
 *   - .pdf files         → brand-new PDF to ingest
 */
@Injectable()
export class FileSystemScaffoldParserService {
  private readonly logger = new Logger(FileSystemScaffoldParserService.name);

  /**
   * Quickly reads just the scaffold version from a ZIP without full parsing.
   * Returns null if the ZIP is not a scaffold or has no version embedded.
   */
  async peekScaffoldVersion(zipBuffer: Buffer): Promise<string | null> {
    if (
      zipBuffer.length < 4 ||
      zipBuffer[0] !== 0x50 ||
      zipBuffer[1] !== 0x4b ||
      zipBuffer[2] !== 0x03 ||
      zipBuffer[3] !== 0x04
    ) {
      return null;
    }
    try {
      const rawEntries = await this.extractRawEntries(zipBuffer);
      // New format
      const versionEntry = rawEntries.find((e) => !e.isDir && e.rawPath === '_scaffold_version');
      if (versionEntry?.fileBuffer) {
        return versionEntry.fileBuffer.toString('utf8').trim() || null;
      }
      // Legacy format
      const rootDirs = rawEntries.filter((e) => e.isDir && !e.rawPath.includes('/'));
      if (rootDirs.length === 1) {
        const { isRef, scaffoldVersion } = extractRefTag(rootDirs[0].rawPath);
        if (isRef && scaffoldVersion) return scaffoldVersion;
      }
    } catch {
      // not a scaffold — fall through
    }
    return null;
  }

  async parse(zipBuffer: Buffer): Promise<ParseResult> {
    if (
      zipBuffer.length < 4 ||
      zipBuffer[0] !== 0x50 ||
      zipBuffer[1] !== 0x4b ||
      zipBuffer[2] !== 0x03 ||
      zipBuffer[3] !== 0x04
    ) {
      throw new BadRequestException('Invalid ZIP file');
    }

    const rawEntries = await this.extractRawEntries(zipBuffer);

    let scaffoldVersion: string | null = null;
    let entriesToProcess = rawEntries;

    // New format: version stored in a root-level `_scaffold_version` metadata file.
    const versionEntry = rawEntries.find((e) => !e.isDir && e.rawPath === '_scaffold_version');
    if (versionEntry?.fileBuffer) {
      scaffoldVersion = versionEntry.fileBuffer.toString('utf8').trim() || null;
      entriesToProcess = rawEntries.filter((e) => !SCAFFOLD_METADATA_FILES.has(e.rawPath));
    } else {
      // Legacy format: single root-level dir tagged [##r,v=<uuid>].
      const rootDirs = rawEntries.filter((e) => e.isDir && !e.rawPath.includes('/'));
      if (rootDirs.length === 1) {
        const { isRef, scaffoldVersion: ver } = extractRefTag(rootDirs[0].rawPath);
        if (isRef && ver) {
          scaffoldVersion = ver;
          const prefix = rootDirs[0].rawPath + '/';
          entriesToProcess = rawEntries
            .filter((e) => e.rawPath !== rootDirs[0].rawPath)
            .map((e) => ({
              ...e,
              rawPath: e.rawPath.startsWith(prefix) ? e.rawPath.slice(prefix.length) : e.rawPath,
            }));
        }
      }
    }

    entriesToProcess = entriesToProcess.filter(
      (entry) => !SCAFFOLD_METADATA_FILES.has(entry.rawPath),
    );

    return { entries: this.processEntries(entriesToProcess), scaffoldVersion };
  }

  // ---------------------------------------------------------------------------
  // Private: ZIP extraction
  // ---------------------------------------------------------------------------

  private extractRawEntries(buffer: Buffer): Promise<RawEntry[]> {
    return new Promise((resolve, reject) => {
      yauzl.fromBuffer(
        buffer,
        { lazyEntries: true, decodeStrings: false, autoClose: true },
        (err, zipfile) => {
          if (err) {
            return reject(new BadRequestException(`Invalid ZIP: ${err.message}`));
          }

          const results: RawEntry[] = [];
          zipfile.readEntry();

          zipfile.on('entry', (entry: yauzl.Entry) => {
            const rawPath =
              typeof entry.fileName === 'string'
                ? entry.fileName
                : (entry.fileName as Buffer).toString('utf8');

            const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');

            if (this.shouldSkip(normalized)) {
              zipfile.readEntry();
              return;
            }

            const isDir = normalized.endsWith('/');

            if (isDir) {
              results.push({
                rawPath: normalized.replace(/\/$/, ''),
                fileBuffer: null,
                isDir: true,
              });
              zipfile.readEntry();
              return;
            }

            const ext = path.extname(normalized).toLowerCase();
            const basename = path.basename(normalized);
            if (ext !== '.txt' && ext !== '.pdf' && basename !== '_scaffold_version') {
              zipfile.readEntry();
              return;
            }

            zipfile.openReadStream(entry, (streamErr, stream) => {
              if (streamErr) {
                zipfile.readEntry();
                return;
              }
              this.streamToBuffer(stream)
                .then((buf) => {
                  results.push({ rawPath: normalized, fileBuffer: buf, isDir: false });
                  zipfile.readEntry();
                })
                .catch(() => zipfile.readEntry());
            });
          });

          zipfile.on('end', () => resolve(results));
          zipfile.on('error', (zipErr) =>
            reject(new BadRequestException(`ZIP read error: ${zipErr.message}`)),
          );
        },
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Private: entry classification
  // ---------------------------------------------------------------------------

  private processEntries(rawEntries: RawEntry[]): ScaffoldEntry[] {
    const entries: ScaffoldEntry[] = [];
    const seenPaths = new Set<string>();
    const seenPagePaths = new Set<string>();

    for (const { rawPath, fileBuffer, isDir } of rawEntries) {
      const rawSegments = rawPath.split('/').filter(Boolean);
      if (rawSegments.length === 0) continue;

      // Canonicalize parent segments (strip [##r] / [##r,n=N] / [n=N] tags)
      const parentCanonical = rawSegments.slice(0, -1).map((s) => this.extractAnyTag(s).name);
      const parentPath = parentCanonical.length > 0 ? parentCanonical.join('/') : null;
      const depth = rawSegments.length - 1;

      // Ensure parent folder entries exist before the child
      if (parentPath) {
        this.synthesizeAncestors(parentPath, entries, seenPaths);
      }

      const lastRaw = rawSegments[rawSegments.length - 1];

      if (isDir) {
        const { name, isRef, orderNumber } = this.extractAnyTag(lastRaw);
        const canonicalPath = [...parentCanonical, name].join('/');
        if (!seenPaths.has(canonicalPath)) {
          seenPaths.add(canonicalPath);
          entries.push({
            path: canonicalPath,
            name,
            orderNumber,
            nodeType: NodeType.FOLDER,
            isRef,
            existingNodeId: null,
            existingDocmostPageId: null,
            fileBuffer: null,
            originalFilename: null,
            depth,
            parentPath,
          });
        } else if (isRef || orderNumber !== null) {
          // A synthetic ancestor was already created for this path (file appeared before
          // its directory entry in the ZIP). Upgrade it with the real directory metadata.
          const idx = entries.findIndex(
            (e) => e.path === canonicalPath && e.nodeType === NodeType.FOLDER,
          );
          if (idx !== -1) {
            entries[idx] = {
              ...entries[idx],
              isRef: entries[idx].isRef || isRef,
              orderNumber: orderNumber ?? entries[idx].orderNumber,
            };
          }
        }
        continue;
      }

      const ext = path.extname(lastRaw).toLowerCase();
      const rawBase = lastRaw.slice(0, lastRaw.length - ext.length);
      const { name, isRef, orderNumber } = this.extractAnyTag(rawBase);
      const canonicalPath = [...parentCanonical, name].join('/');

      if (ext === '.txt' && fileBuffer) {
        if (!isRef) {
          this.logger.warn(
            `Skipping .txt file without [##r] tag — not a scaffold reference: ${rawPath}`,
          );
          continue;
        }
        const entry = this.parseStub(name, isRef, orderNumber, fileBuffer, canonicalPath, parentPath, depth);
        if (entry?.nodeType === NodeType.PAGE && !seenPagePaths.has(entry.path)) {
          seenPagePaths.add(entry.path);
          entries.push(entry);
        } else if (entry && !seenPaths.has(entry.path)) {
          seenPaths.add(entry.path);
          entries.push(entry);
        }
        continue;
      }

      if (ext === '.pdf' && fileBuffer) {
        if (fileBuffer.length < 4 || fileBuffer.toString('ascii', 0, 4) !== '%PDF') {
          this.logger.warn(`Skipping file with invalid PDF magic bytes: ${rawPath}`);
          continue;
        }

        // Plain .pdf files are always new additions — they never carry [##r]
        const parentFolderName = parentCanonical[parentCanonical.length - 1] ?? null;
        const nodeType =
          parentFolderName && name.toLowerCase() === parentFolderName.toLowerCase()
            ? NodeType.PAGE_PDF
            : NodeType.PDF;
        const pdfPath = this.ensurePdfPath(canonicalPath);

        if (!seenPaths.has(pdfPath)) {
          seenPaths.add(pdfPath);
          entries.push({
            path: pdfPath,
            name,
            orderNumber,
            nodeType,
            isRef: false,
            existingNodeId: null,
            existingDocmostPageId: null,
            fileBuffer,
            originalFilename: lastRaw,
            depth,
            parentPath,
          });
        }
      }
    }

    return entries;
  }

  private parseStub(
    name: string,
    isRef: boolean,
    orderNumber: number | null,
    buf: Buffer,
    canonicalPath: string,
    parentPath: string | null,
    depth: number,
  ): ScaffoldEntry | null {
    const fields: Record<string, string> = {};
    for (const line of buf.toString('utf-8').split('\n')) {
      const m = STUB_FIELD_RE.exec(line.trim());
      if (m) fields[m[1]] = m[2].trim();
    }

    const fsNodeId = fields['fs_node_id'];
    const nodeType = (fields['node_type'] as NodeType) || NodeType.PDF;
    const nodePath =
      nodeType === NodeType.PDF || nodeType === NodeType.PAGE_PDF
        ? this.ensurePdfPath(canonicalPath)
        : canonicalPath;

    // Pure Docmost page stub (no FsNode backing it)
    if (nodeType === NodeType.PAGE) {
      const docmostPageId = fields['docmost_page_id'];
      if (!docmostPageId) return null;
      const parentFolderName = parentPath?.split('/').pop() ?? null;
      const isFolderIndexPage =
        parentPath !== null && parentFolderName?.toLowerCase() === name.toLowerCase();
      const pagePath = isFolderIndexPage ? parentPath : canonicalPath;
      const pageParentPath = isFolderIndexPage
        ? this.parentPath(parentPath)
        : parentPath;
      const pageDepth = pagePath.split('/').filter(Boolean).length - 1;
      return {
        path: pagePath,
        name,
        orderNumber,
        nodeType: NodeType.PAGE,
        isRef,
        existingNodeId: fsNodeId && fsNodeId !== 'pending' && fsNodeId !== 'none' ? fsNodeId : null,
        existingDocmostPageId: docmostPageId,
        fileBuffer: null,
        originalFilename: null,
        depth: pageDepth,
        parentPath: pageParentPath,
      };
    }

    if (!fsNodeId || fsNodeId === 'pending' || fsNodeId === 'none') return null;

    return {
      path: nodePath,
      name,
      orderNumber,
      nodeType,
      isRef,
      existingNodeId: fsNodeId,
      existingDocmostPageId: null,
      fileBuffer: null,
      originalFilename: null,
      depth,
      parentPath,
    };
  }

  private ensurePdfPath(canonicalPath: string): string {
    return canonicalPath.toLowerCase().endsWith('.pdf')
      ? canonicalPath
      : `${canonicalPath}.pdf`;
  }

  private parentPath(pathValue: string): string | null {
    const lastSlash = pathValue.lastIndexOf('/');
    return lastSlash > -1 ? pathValue.substring(0, lastSlash) : null;
  }

  private extractAnyTag(raw: string): {
    name: string;
    isRef: boolean;
    orderNumber: number | null;
  } {
    const ref = extractRefTag(raw);
    if (ref.isRef) {
      return {
        name: ref.name,
        isRef: true,
        orderNumber: ref.orderNumber,
      };
    }
    const order = extractOrderTag(raw);
    return {
      name: order.name,
      isRef: false,
      orderNumber: order.orderNumber,
    };
  }

  private synthesizeAncestors(
    parentPath: string,
    entries: ScaffoldEntry[],
    seenPaths: Set<string>,
  ): void {
    const segments = parentPath.split('/');
    for (let i = 0; i < segments.length; i++) {
      const partialPath = segments.slice(0, i + 1).join('/');
      if (seenPaths.has(partialPath)) continue;
      seenPaths.add(partialPath);
      entries.push({
        path: partialPath,
        name: segments[i],
        orderNumber: null,
        nodeType: NodeType.FOLDER,
        isRef: false,
        existingNodeId: null,
        existingDocmostPageId: null,
        fileBuffer: null,
        originalFilename: null,
        depth: i,
        parentPath: i > 0 ? segments.slice(0, i).join('/') : null,
      });
    }
  }

  private shouldSkip(normalizedPath: string): boolean {
    for (const prefix of SKIP_PREFIXES) {
      if (normalizedPath.startsWith(prefix)) return true;
    }
    return path.basename(normalizedPath).startsWith('.');
  }

  private streamToBuffer(stream: Readable): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer | Uint8Array) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }
}
