import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { FsLimits, ParsedNode, NodeType } from '../types/file-system.types';

/** PDF magic bytes: %PDF */
const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46]);

/** ZIP magic bytes: PK\x03\x04 */
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** Allowed filename characters (excluding path separator and extension dot). */
const SAFE_NAME_RE = /^[a-zA-Z0-9 _\-().]+$/;

@Injectable()
export class FileSystemValidatorService {
  validateZipMagicBytes(buf: Buffer): void {
    if (buf.length < 4 || !buf.subarray(0, 4).equals(ZIP_MAGIC)) {
      throw new BadRequestException(
        'Uploaded file is not a valid ZIP archive (magic byte check failed)',
      );
    }
  }

  validateZipSize(byteLength: number, limits: FsLimits): void {
    if (byteLength > limits.maxZipBytes) {
      throw new PayloadTooLargeException(
        `ZIP file exceeds the ${limits.maxZipBytes / 1024 / 1024} MB limit`,
      );
    }
  }

  validateEntryName(name: string): void {
    if (name.includes('\0')) {
      throw new BadRequestException(
        `Filename contains null bytes: "${name}"`,
      );
    }
    if (name.includes('..')) {
      throw new BadRequestException(
        `Filename contains path traversal sequence: "${name}"`,
      );
    }
    if (name.startsWith('/') || name.startsWith('\\')) {
      throw new BadRequestException(
        `Filename must not start with a path separator: "${name}"`,
      );
    }
  }

  validateParsedNodes(nodes: ParsedNode[], limits: FsLimits): void {
    if (nodes.length === 0) {
      throw new BadRequestException('ZIP archive is empty or contains no valid entries');
    }

    if (nodes.length > limits.maxNodeCount) {
      throw new BadRequestException(
        `ZIP archive contains too many entries (${nodes.length}). Limit is ${limits.maxNodeCount}`,
      );
    }

    const paths = new Set<string>();

    for (const node of nodes) {
      if (node.depth > limits.maxDepth) {
        throw new BadRequestException(
          `Folder depth exceeds the maximum of ${limits.maxDepth} levels: "${node.path}"`,
        );
      }

      if (paths.has(node.path)) {
        throw new UnprocessableEntityException(
          `Duplicate path detected in ZIP: "${node.path}"`,
        );
      }
      paths.add(node.path);

      const nameParts = node.name.split('.');
      const baseName = nameParts[0];

      if (!SAFE_NAME_RE.test(baseName)) {
        throw new BadRequestException(
          `Filename "${node.name}" contains invalid characters. ` +
            'Only alphanumeric, spaces, hyphens, underscores, parentheses, and dots are allowed.',
        );
      }

      if (node.nodeType === NodeType.PAGE_PDF) {
        const parentName = node.parentPath?.split('/').pop() ?? '';
        if (node.name !== parentName) {
          throw new UnprocessableEntityException(
            `page_pdf "${node.path}" name must exactly match its parent folder name "${parentName}"`,
          );
        }
      }
    }
  }

  validatePdfMagicBytes(buf: Buffer, filename: string): void {
    if (buf.length < 4 || !buf.subarray(0, 4).equals(PDF_MAGIC)) {
      throw new BadRequestException(
        `"${filename}" is not a valid PDF file (magic byte check failed)`,
      );
    }
  }
}
