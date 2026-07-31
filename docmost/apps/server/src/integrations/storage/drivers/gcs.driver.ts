import { Storage, StorageOptions } from '@google-cloud/storage';
import { Readable } from 'stream';
import { GcsStorageConfig, StorageOption } from '../interfaces';
import { StorageDriver } from '../interfaces/storage-driver.interface';
import { getMimeType } from '../../../common/helpers';
import { Logger } from '@nestjs/common';

export class GcsDriver implements StorageDriver {
  private readonly storage: Storage;
  private readonly config: GcsStorageConfig;
  private readonly logger = new Logger(GcsDriver.name);

  constructor(config: GcsStorageConfig) {
    this.config = config;

    const opts: StorageOptions = {};
    if (config.projectId) opts.projectId = config.projectId;
    if (config.apiEndpoint) opts.apiEndpoint = config.apiEndpoint;

    this.storage = new Storage(opts);
  }

  private bucket() {
    return this.storage.bucket(this.config.bucket);
  }

  async upload(filePath: string, file: Buffer | Readable): Promise<void> {
    const contentType = getMimeType(filePath);
    const gcsFile = this.bucket().file(filePath);

    await new Promise<void>((resolve, reject) => {
      const writeStream = gcsFile.createWriteStream({
        metadata: { contentType },
        resumable: false,
      });

      if (Buffer.isBuffer(file)) {
        const readable = Readable.from(file);
        readable.pipe(writeStream);
      } else {
        file.pipe(writeStream);
      }

      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });
  }

  async uploadStream(
    filePath: string,
    file: Readable,
    _options?: { recreateClient?: boolean },
  ): Promise<void> {
    const contentType = getMimeType(filePath);
    const gcsFile = this.bucket().file(filePath);

    await new Promise<void>((resolve, reject) => {
      const writeStream = gcsFile.createWriteStream({
        metadata: { contentType },
        resumable: false,
      });
      file.pipe(writeStream);
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });
  }

  async copy(fromFilePath: string, toFilePath: string): Promise<void> {
    await this.bucket().file(fromFilePath).copy(this.bucket().file(toFilePath));
  }

  async read(filePath: string): Promise<Buffer> {
    const [contents] = await this.bucket().file(filePath).download();
    return contents;
  }

  async readStream(filePath: string): Promise<Readable> {
    return this.bucket().file(filePath).createReadStream() as unknown as Readable;
  }

  async readRangeStream(
    filePath: string,
    range: { start: number; end: number },
  ): Promise<Readable> {
    return this.bucket().file(filePath).createReadStream({
      start: range.start,
      end: range.end,
    }) as unknown as Readable;
  }

  async exists(filePath: string): Promise<boolean> {
    const [exists] = await this.bucket().file(filePath).exists();
    return exists;
  }

  async delete(filePath: string): Promise<void> {
    try {
      await this.bucket().file(filePath).delete();
    } catch (err: any) {
      // 404 means already gone — treat as success
      if (err?.code !== 404) throw err;
    }
  }

  async getSignedUrl(filePath: string, expireIn: number): Promise<string> {
    const [url] = await this.bucket().file(filePath).getSignedUrl({
      action: 'read',
      expires: Date.now() + expireIn * 1000,
      version: 'v4',
    });
    return url;
  }

  getUrl(filePath: string): string {
    if (this.config.baseUrl) {
      return `${this.config.baseUrl.replace(/\/$/, '')}/${filePath}`;
    }
    if (this.config.apiEndpoint) {
      // local emulator URL format
      return `${this.config.apiEndpoint.replace(/\/$/, '')}/${this.config.bucket}/${filePath}`;
    }
    return `https://storage.googleapis.com/${this.config.bucket}/${filePath}`;
  }

  getDriver(): Storage {
    return this.storage;
  }

  getDriverName(): string {
    return StorageOption.GCS;
  }

  getConfig(): Record<string, any> {
    return { ...this.config };
  }
}
