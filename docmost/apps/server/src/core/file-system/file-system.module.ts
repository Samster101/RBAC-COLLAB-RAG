import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { FileSystemController } from './file-system.controller';
import { FileSystemInternalController } from './file-system-internal.controller';
import { FileSystemService } from './services/file-system.service';
import { FileSystemExportService } from './services/file-system-export.service';
import { FileSystemParserService } from './services/file-system-parser.service';
import { FileSystemValidatorService } from './services/file-system-validator.service';
import { FileSystemScaffoldParserService } from './services/file-system-scaffold-parser.service';
import { FileSystemDiffService } from './services/file-system-diff.service';
import { FileSystemReingestService } from './services/file-system-reingest.service';
import { FileSystemRollbackService } from './services/file-system-rollback.service';
import { FileSystemPageSyncService } from './services/file-system-page-sync.service';
import { FileSystemUploadSyncService } from './services/file-system-upload-sync.service';
import { FileSystemUploadRecoveryService } from './services/file-system-upload-recovery.service';
import { FileSystemProcessor } from './processors/file-system.processor';
import { FileSystemSpaceListener } from './file-system-space.listener';
import { FsTreeRepo } from './repos/fs-tree.repo';
import { FsNodeRepo } from './repos/fs-node.repo';
import { FsDictRepo } from './repos/fs-dict.repo';
import { QueueName } from '../../integrations/queue/constants';
import { StorageModule } from '../../integrations/storage/storage.module';
import { CaslModule } from '../casl/casl.module';

@Module({
  imports: [
    BullModule.registerQueue({ name: QueueName.FILE_SYSTEM_QUEUE }),
    StorageModule,
    CaslModule,
  ],
  controllers: [FileSystemController, FileSystemInternalController],
  providers: [
    FileSystemService,
    FileSystemExportService,
    FileSystemScaffoldParserService,
    FileSystemDiffService,
    FileSystemReingestService,
    FileSystemParserService,
    FileSystemValidatorService,
    FileSystemProcessor,
    FileSystemRollbackService,
    FileSystemPageSyncService,
    FileSystemUploadSyncService,
    FileSystemUploadRecoveryService,
    FileSystemSpaceListener,
    FsTreeRepo,
    FsNodeRepo,
    FsDictRepo,
  ],
  exports: [FileSystemService, FileSystemUploadSyncService, FileSystemUploadRecoveryService],
})
export class FileSystemModule {}
