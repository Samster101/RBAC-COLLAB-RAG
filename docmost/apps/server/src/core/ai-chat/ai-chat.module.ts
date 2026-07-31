import { Module } from '@nestjs/common';
import { AiChatController } from './ai-chat.controller';
import { AiChatService } from './ai-chat.service';
import { AiChatRepo } from './ai-chat.repo';
import { PageSyncService } from './page-sync.service';
import { PageSyncListener } from './page-sync.listener';
import { AiQueueProcessor } from './ai-queue.processor';
import { RagModule } from '../rag/rag.module';
import { DatabaseModule } from '@docmost/db/database.module';

@Module({
  imports: [RagModule, DatabaseModule],
  controllers: [AiChatController],
  providers: [
    AiChatService,
    AiChatRepo,
    PageSyncService,
    PageSyncListener,
    AiQueueProcessor,
  ],
})
export class AiChatModule {}
