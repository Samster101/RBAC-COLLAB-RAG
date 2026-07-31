import { IsInt, IsString, MaxLength, Min } from 'class-validator';

export class UpdateWorkspaceConfigDto {
  @IsString()
  @MaxLength(128)
  key: string;

  @IsString()
  @MaxLength(16384)
  value: string;

  @IsInt()
  @Min(0)
  expectedVersion: number;
}

export class DeleteWorkspaceConfigDto {
  @IsString()
  @MaxLength(128)
  key: string;

  @IsInt()
  @Min(1)
  expectedVersion: number;
}
