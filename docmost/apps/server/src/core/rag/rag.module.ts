import { Module } from '@nestjs/common';
import { RagService } from './rag.service';
import { RagUploadController } from './rag-upload.controller';
import { InternalRagController } from './internal-rag.controller';
import { PageModule } from '../../core/page/page.module';
import { PageAccessModule } from '../page/page-access/page-access.module';
import { FileSystemModule } from '../file-system/file-system.module';

@Module({
  imports: [PageModule, PageAccessModule, FileSystemModule],
  controllers: [RagUploadController, InternalRagController],
  providers: [RagService],
  exports: [RagService],
})
export class RagModule {}
