import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EnvironmentService } from './environment.service';

const ALL_FEATURES = [
  'sso:custom',
  'sso:google',
  'mfa',
  'api:keys',
  'comment:resolution',
  'ai',
  'import:confluence',
  'import:docx',
  'import:pdf',
  'attachment:indexing',
  'security:settings',
  'mcp',
  'scim',
  'page:verification',
  'audit:logs',
  'retention',
  'templates',
  'comment:viewer',
];

@Injectable()
export class LicenseCheckService {
  constructor(
    private moduleRef: ModuleRef,
    private environmentService: EnvironmentService,
  ) {}

  isValidEELicense(_licenseKey: string): boolean {
    return true;
  }

  hasFeature(_licenseKey: string, _feature: string, _plan?: string): boolean {
    return true;
  }

  getFeatures(_licenseKey: string): string[] {
    return ALL_FEATURES;
  }

  resolveFeatures(_licenseKey: string, plan: string): string[] {
    return ALL_FEATURES;
  }

  resolveTier(_licenseKey: string, plan: string): string {
    if (this.environmentService.isCloud()) {
      return plan ?? 'standard';
    }

    return 'enterprise';
  }
}
