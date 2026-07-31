import { BadRequestException, Injectable, Logger, PayloadTooLargeException } from '@nestjs/common';
import * as yauzl from 'yauzl';
import * as path from 'path';
import { Readable } from 'stream';
import {
  FsLimits,
  NodeType,
  ParsedNode,
  ParsedTree,
} from '../types/file-system.types';
import { FileSystemValidatorService } from './file-system-validator.service';
import { extractOrderTag } from '../utils/order-tag.utils';
import { extractRefTag } from '../utils/ref-tag.utils';

/** Entries with these prefixes are always skipped. */
const SKIP_PREFIXES = ['__MACOSX/', '.', 'Thumbs.db'];

@Injectable()
export class FileSystemParserService {
  private readonly logger = new Logger(FileSystemParserService.name);

  constructor(private readonly validator: FileSystemValidatorService) {}

  async parseZip(buffer: Buffer, limits: FsLimits): Promise<ParsedTree> {
    this.validator.validateZipMagicBytes(buffer);
    this.validator.validateZipSize(buffer.byteLength, limits);

    const rawEntries = await this.extractEntries(buffer, limits);
    const nodes = this.classifyEntries(rawEntries);

    this.validator.validateParsedNodes(nodes, limits);
    const dict = this.buildDictionary(nodes);

    return { nodes, dict };
  }

  private extractEntries(
    buffer: Buffer,
    limits: FsLimits,
  ): Promise<Array<{ normalizedPath: string; fileBuffer: Buffer | null; isDir: boolean }>> {
    return new Promise((resolve, reject) => {
      yauzl.fromBuffer(
        buffer,
        { lazyEntries: true, decodeStrings: false, autoClose: true },
        (err, zipfile) => {
          if (err) return reject(new BadRequestException(`Invalid ZIP archive: ${err.message}`));

          const entries: Array<{
            normalizedPath: string;
            fileBuffer: Buffer | null;
            isDir: boolean;
          }> = [];
          let totalUncompressed = 0;
          let entryCount = 0;

          zipfile.readEntry();

          zipfile.on('entry', (entry: yauzl.Entry) => {
            const rawName =
              typeof entry.fileName === 'string'
                ? entry.fileName
                : (entry.fileName as Buffer).toString('utf8');

            const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');

            if (this.shouldSkip(normalized)) {
              zipfile.readEntry();
              return;
            }

            try {
              this.validator.validateEntryName(normalized);
            } catch (validationErr) {
              zipfile.close();
              return reject(validationErr);
            }

            entryCount++;
            if (entryCount > limits.maxNodeCount) {
              zipfile.close();
              return reject(
                new BadRequestException(
                  `ZIP archive exceeds the maximum of ${limits.maxNodeCount} entries`,
                ),
              );
            }

            const isDir = /\/$/.test(rawName);

            if (isDir) {
              entries.push({ normalizedPath: normalized.replace(/\/$/, ''), fileBuffer: null, isDir: true });
              zipfile.readEntry();
              return;
            }

            const ext = path.extname(normalized).toLowerCase();
            if (ext !== '.pdf') {
              this.logger.debug(`Skipping non-PDF entry: ${normalized}`);
              zipfile.readEntry();
              return;
            }

            totalUncompressed += entry.uncompressedSize;
            if (totalUncompressed > limits.maxUncompressedBytes) {
              zipfile.close();
              return reject(
                new PayloadTooLargeException(
                  `ZIP uncompressed content exceeds the ${limits.maxUncompressedBytes / 1024 / 1024} MB limit`,
                ),
              );
            }

            zipfile.openReadStream(entry, (openErr, stream) => {
              if (openErr) {
                zipfile.close();
                return reject(openErr);
              }
              this.streamToBuffer(stream)
                .then((buf) => {
                  entries.push({ normalizedPath: normalized, fileBuffer: buf, isDir: false });
                  zipfile.readEntry();
                })
                .catch((readErr) => {
                  zipfile.close();
                  reject(readErr);
                });
            });
          });

          zipfile.on('end', () => resolve(entries));
          zipfile.on('error', (zipErr) =>
            reject(new BadRequestException(`ZIP read error: ${zipErr.message}`)),
          );
        },
      );
    });
  }

  private classifyEntries(
    rawEntries: Array<{ normalizedPath: string; fileBuffer: Buffer | null; isDir: boolean }>,
  ): ParsedNode[] {
    const nodes: ParsedNode[] = [];
    const positionCounters: Record<string, number> = {};

    // Build a set of stripped folder paths for parent matching
    const strippedFolderPaths = new Set<string>();

    // First pass: collect all directory paths (stripped) so we can detect missing ancestors
    for (const entry of rawEntries) {
      if (entry.isDir) {
        const stripped = this.stripTagsFromPath(entry.normalizedPath.replace(/\/$/, ''));
        strippedFolderPaths.add(stripped);
      }
    }

    const allStrippedPaths = rawEntries.map((e) =>
      this.stripTagsFromPath(e.normalizedPath.replace(/\/$/, '')),
    );

    for (const entry of rawEntries) {
      const { normalizedPath, fileBuffer, isDir } = entry;
      const rawSegments = normalizedPath.replace(/\/$/, '').split('/').filter(Boolean);

      // Strip tags from each path segment to build the canonical path
      const strippedSegments = rawSegments.map((seg) => {
        const ext = path.extname(seg);
        const base = seg.slice(0, seg.length - ext.length);
        const { name: stripped } = this.extractAnyTag(base);
        return stripped + ext;
      });

      const depth = strippedSegments.length - 1;
      const lastSegment = strippedSegments[strippedSegments.length - 1];
      const strippedPath = strippedSegments.join('/');
      const parentPath =
        strippedSegments.length > 1
          ? strippedSegments.slice(0, -1).join('/')
          : null;

      const posKey = parentPath ?? '__root__';
      positionCounters[posKey] = positionCounters[posKey] ?? 0;
      const position = positionCounters[posKey]++;

      if (isDir) {
        const rawDirName = rawSegments[rawSegments.length - 1];
        const { name, orderNumber } = this.extractAnyTag(rawDirName);

        nodes.push({
          name,
          originalFilename: null,
          nodeType: NodeType.FOLDER,
          path: strippedPath,
          depth,
          position,
          orderNumber,
          parentPath,
          fileBuffer: null,
        });
        continue;
      }

      const ext = path.extname(lastSegment);
      const baseName = lastSegment.slice(0, lastSegment.length - ext.length);

      // For PDFs: extract tag from the raw base name (before stripping)
      const rawBaseName = rawSegments[rawSegments.length - 1];
      const rawBaseWithoutExt = rawBaseName.slice(
        0,
        rawBaseName.length - path.extname(rawBaseName).length,
      );
      const { orderNumber } = this.extractAnyTag(rawBaseWithoutExt);

      const parentFolderName = parentPath ? parentPath.split('/').pop()! : null;
      // page_pdf: stripped PDF base name matches stripped parent folder name
      const nodeType =
        parentFolderName && baseName === parentFolderName
          ? NodeType.PAGE_PDF
          : NodeType.PDF;

      nodes.push({
        name: baseName,
        originalFilename: path.basename(normalizedPath),
        nodeType,
        path: strippedPath,
        depth,
        position,
        orderNumber,
        parentPath,
        fileBuffer,
      });

      if (
        parentPath &&
        !strippedFolderPaths.has(parentPath) &&
        !allStrippedPaths.includes(parentPath)
      ) {
        this.synthesizeFolderAncestors(parentPath, nodes, positionCounters);
      }
    }

    nodes.sort((a, b) => a.depth - b.depth || a.position - b.position);
    return nodes;
  }

  /** Strip [n=N] or [##r,n=N] / [##r] tags from every segment of a slash-separated path. */
  private stripTagsFromPath(normalizedPath: string): string {
    return normalizedPath
      .split('/')
      .map((seg) => {
        const ext = path.extname(seg);
        const base = seg.slice(0, seg.length - ext.length);
        const { name } = this.extractAnyTag(base);
        return name + ext;
      })
      .join('/');
  }

  /** Strips either [##r,n=N] / [##r] (new) or [n=N] (legacy) tags from a raw base name. */
  private extractAnyTag(raw: string): { name: string; orderNumber: number | null } {
    const ref = extractRefTag(raw);
    if (ref.isRef) return { name: ref.name, orderNumber: ref.orderNumber };
    return extractOrderTag(raw);
  }

  /**
   * Some zips omit explicit directory entries. If a PDF lives at
   * "Introduction/Chapter1/doc.pdf" but "Introduction/Chapter1/" was never
   * in the zip, we synthesize the missing folder nodes so the tree is complete.
   */
  private synthesizeFolderAncestors(
    folderPath: string,
    nodes: ParsedNode[],
    positionCounters: Record<string, number>,
  ): void {
    const existing = new Set(nodes.map((n) => n.path));
    const segments = folderPath.split('/').filter(Boolean);

    for (let i = 0; i < segments.length; i++) {
      const partialPath = segments.slice(0, i + 1).join('/');
      if (existing.has(partialPath)) continue;

      const name = segments[i];
      const parentPath = i > 0 ? segments.slice(0, i).join('/') : null;
      const posKey = parentPath ?? '__root__';
      positionCounters[posKey] = (positionCounters[posKey] ?? 0);
      const position = positionCounters[posKey]++;

      nodes.push({
        name,
        originalFilename: null,
        nodeType: NodeType.FOLDER,
        path: partialPath,
        depth: i,
        position,
        parentPath,
        fileBuffer: null,
        orderNumber: null,
      });
      existing.add(partialPath);
    }
  }

  private buildDictionary(nodes: ParsedNode[]): Record<string, unknown> {
    const dict: Record<string, unknown> = {};

    for (const node of nodes) {
      const segments = node.path.split('/').filter(Boolean);
      let cursor = dict as Record<string, unknown>;

      for (let i = 0; i < segments.length - 1; i++) {
        if (!cursor[segments[i]]) {
          cursor[segments[i]] = {};
        }
        cursor = cursor[segments[i]] as Record<string, unknown>;
      }

      cursor[segments[segments.length - 1]] = {
        __id: null,
        __type: node.nodeType,
      };
    }

    return dict;
  }

  private shouldSkip(normalizedPath: string): boolean {
    for (const prefix of SKIP_PREFIXES) {
      if (normalizedPath.startsWith(prefix)) return true;
    }
    const basename = path.basename(normalizedPath);
    return basename.startsWith('.');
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
