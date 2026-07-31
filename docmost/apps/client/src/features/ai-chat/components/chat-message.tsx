import { useCallback } from "react";
import { useNavigate } from "react-router";
import DOMPurify from "dompurify";
import {
  IconFile,
  IconFileText,
  IconLoader2,
  IconPhoto,
} from "@tabler/icons-react";
import { markdownToHtml } from "@docmost/editor-ext";
import type {
  AiChatCitationSource,
  AiChatMessage,
  AiChatToolCall,
} from "../types/ai-chat.types";
import ChatToolGroup from "./chat-tool-group";
import classes from "../styles/chat-message.module.css";
import CopyTextButton from "@/components/common/copy.tsx";

const chatSanitizer = DOMPurify();
chatSanitizer.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href") || "";
    if (href.startsWith("http://") || href.startsWith("https://")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  }
});

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif"];

function getCitedSources(message: AiChatMessage): AiChatCitationSource[] {
  const sources = (message.metadata?.sources as AiChatCitationSource[]) || [];
  const citedSourceIds = (message.metadata?.citedSourceIds as string[]) || [];
  if (!sources.length) return [];
  if (!citedSourceIds.length) return [];

  const citedSet = new Set(citedSourceIds);
  const seen = new Set<string>();

  return sources.filter((source) => {
    if (!citedSet.has(source.sourceId)) return false;

    const key = getSourceKey(source);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatSourceLabel(source: AiChatCitationSource): string {
  const section = source.sectionPath?.filter(Boolean).join(" > ");
  return section || source.title || source.sourceId;
}

function getSourceKey(source: AiChatCitationSource): string {
  return [
    source.pageId || source.documentId,
    source.title,
    source.sectionPath?.filter(Boolean).join("/"),
    source.pageNumber ?? "",
  ].join("|");
}

function getCitationIndexBySourceId(
  message: AiChatMessage,
  citedSources: AiChatCitationSource[],
): Map<string, number> {
  const allSources = (message.metadata?.sources as AiChatCitationSource[]) || [];
  const indexByKey = new Map(
    citedSources.map((source, index) => [getSourceKey(source), index + 1]),
  );

  return new Map(
    allSources
      .map((source) => [source.sourceId, indexByKey.get(getSourceKey(source))])
      .filter((entry): entry is [string, number] => Boolean(entry[1])),
  );
}

function normalizeCitationMarkers(
  content: string | null | undefined,
  citationIndexBySourceId: Map<string, number>,
): string {
  if (!content || citationIndexBySourceId.size === 0) return content || "";

  return content.replace(/(?:\[S\d+\])+/g, (match) => {
    const indexes = Array.from(match.matchAll(/\[S(\d+)\]/g))
      .map((sourceMatch) =>
        citationIndexBySourceId.get(`S${sourceMatch[1]}`),
      )
      .filter((index): index is number => Boolean(index));

    const uniqueIndexes = indexes.filter(
      (index, position) => indexes.indexOf(index) === position,
    );

    return uniqueIndexes.length ? `[${uniqueIndexes.join(", ")}]` : match;
  });
}

type Props = {
  message: AiChatMessage;
  isStreaming?: boolean;
  streamingContent?: string;
  streamingToolCalls?: AiChatToolCall[];
};

export default function ChatMessage({
  message,
  isStreaming,
  streamingContent,
  streamingToolCalls,
}: Props) {
  const navigate = useNavigate();

  const handleContentClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      const anchor = target.closest("a");
      if (!anchor) return;

      const href = anchor.getAttribute("href");
      if (href && (href.startsWith("/s/") || href.startsWith("/p/"))) {
        e.preventDefault();
        navigate(href);
      }
    },
    [navigate],
  );

  if (message.role === "tool") return null;

  const isUser = message.role === "user";
  const content = isStreaming ? streamingContent : message.content;
  const toolCalls = isStreaming ? streamingToolCalls : message.toolCalls;
  const citedSources = !isStreaming ? getCitedSources(message) : [];
  const citationIndexBySourceId = !isStreaming
    ? getCitationIndexBySourceId(message, citedSources)
    : new Map<string, number>();
  const displayContent = !isStreaming
    ? normalizeCitationMarkers(content, citationIndexBySourceId)
    : content;

  if (isUser) {
    const userDisplayContent = (content || "").replace(
      /\n\n<referenced_pages>[\s\S]*<\/referenced_pages>$/,
      "",
    );
    const attachments =
      (message.metadata?.attachments as {
        id: string;
        fileName: string;
        fileExt: string;
      }[]) || [];
    const mentionedPages =
      (message.metadata?.mentionedPages as { id: string; title: string }[]) ||
      [];

    return (
      <div className={classes.userMessage}>
        <div className={classes.userBubble}>
          {(attachments.length > 0 || mentionedPages.length > 0) && (
            <div className={classes.messageAttachments}>
              {mentionedPages.map((p) => (
                <span key={p.id} className={classes.messageAttachmentChip}>
                  <IconFileText size={13} />
                  {p.title || "Untitled"}
                </span>
              ))}
              {attachments.map((a) => (
                <span key={a.id} className={classes.messageAttachmentChip}>
                  {IMAGE_EXTENSIONS.includes(a.fileExt) ? (
                    <IconPhoto size={13} />
                  ) : (
                    <IconFile size={13} />
                  )}
                  {a.fileName}
                </span>
              ))}
            </div>
          )}
          {userDisplayContent}
        </div>
      </div>
    );
  }

  return (
    <div className={classes.assistantMessage}>
      <div className={classes.messageContent}>
        {toolCalls && toolCalls.length > 0 && (
          <ChatToolGroup toolCalls={toolCalls} isStreaming={isStreaming} />
        )}
        {displayContent && (
          <div
            onClick={handleContentClick}
            dangerouslySetInnerHTML={{
              __html: chatSanitizer.sanitize(
                markdownToHtml(displayContent) as string,
                { ADD_ATTR: ["target", "rel"] },
              ),
            }}
          />
        )}
        {isStreaming && (
          <>
            {!content && (
              <span className={classes.processingIndicator}>
                <IconLoader2 size={16} className={classes.processingSpinner} />
                Thinking
              </span>
            )}
            <span className={classes.streamingCursor} />
          </>
        )}
        {citedSources.length > 0 && (
          <div className={classes.citationSection} aria-label="Sources">
            <div className={classes.citationHeading}>Sources</div>
            <ol className={classes.citationList}>
              {citedSources.map((source, index) => {
              const label = formatSourceLabel(source);
              const sourceText = `${index + 1}. ${label}`;
              return source.pageId ? (
                <li
                  key={source.sourceId}
                  className={classes.citationItem}
                >
                  <a
                    className={classes.citationLink}
                    href={`/p/${source.pageId}`}
                    title={sourceText}
                    onClick={(event) => {
                      event.preventDefault();
                      navigate(`/p/${source.pageId}`);
                    }}
                  >
                    {label}
                  </a>
                </li>
              ) : (
                <li
                  key={source.sourceId}
                  className={classes.citationItem}
                  title={sourceText}
                >
                  <span>{label}</span>
                </li>
              );
              })}
            </ol>
          </div>
        )}
      </div>
      {!isStreaming && message.content && (
        <div className={classes.messageActions}>
          <CopyTextButton text={message?.content} />
        </div>
      )}
    </div>
  );
}
