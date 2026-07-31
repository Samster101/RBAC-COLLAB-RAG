import {
  IsArray,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

export class CreateChatDto {}

export class ListChatsDto {
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Min(1)
  @Max(50)
  limit = 20;

  @IsOptional()
  @IsString()
  cursor?: string;
}

export class ChatIdDto {
  @IsUUID()
  chatId: string;
}

export class UpdateChatTitleDto {
  @IsUUID()
  chatId: string;

  @IsString()
  title: string;
}

export class SearchChatsDto {
  @IsString()
  query: string;
}

export class SendMessageDto {
  @IsOptional()
  @IsUUID()
  chatId?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  mentionedPageIds?: string[];

  @IsOptional()
  @IsUUID()
  contextPageId?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  attachmentIds?: string[];
}
