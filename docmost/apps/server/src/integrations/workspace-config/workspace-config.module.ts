import { Global, Module } from '@nestjs/common';
import { WorkspaceConfigService } from '../../core/workspace/services/workspace-config.service';

@Global()
@Module({
  providers: [WorkspaceConfigService],
  exports: [WorkspaceConfigService],
})
export class WorkspaceConfigModule {}
