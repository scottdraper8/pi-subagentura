import { isCompletionEvent, type SubagentEvent } from "./artifact";

/** True only for a child-local aborted settlement that is intentionally quiet. */
export function isQuietChildInterruption(event: SubagentEvent): boolean {
  return (
    event.type === "completion" &&
    event.source === "agent_settled" &&
    event.outcome === "error" &&
    event.agentStopReason === "aborted"
  );
}

/** True when the event should trigger a wakeup notification to the parent. */
export function shouldNotify(event: SubagentEvent): boolean {
  return isCompletionEvent(event) && !isQuietChildInterruption(event);
}

const REDACTED = "[REDACTED]";

const TOKEN_PATTERN =
  /(sk-[A-Za-z0-9]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|AKIA[\w]{16}|ghp_[\w]{36}|gho_[\w]{36}|ghu_[\w]{36}|xox[abp]-[\w-]+|AIza[\w-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;

const PEM_HEADER = /-----BEGIN[\s\w]+KEY-----/g;
const PEM_FOOTER = /-----END[\s\w]+KEY-----/y;
/** Longest PEM body redacted with its header; a farther END is not joined. */
const MAX_PEM_BODY = 16_384;

interface Span {
  readonly start: number;
  readonly end: number;
}

/** The first END line starting at or after `from`. */
function nextPemFooter(text: string, from: number): Span | undefined {
  let at = text.indexOf("-----END", from);
  while (at !== -1) {
    PEM_FOOTER.lastIndex = at;
    if (PEM_FOOTER.test(text)) return { start: at, end: PEM_FOOTER.lastIndex };
    at = text.indexOf("-----END", at + 1);
  }
  return undefined;
}

/**
 * Redact each PEM key block from its BEGIN line through the first END line
 * within `MAX_PEM_BODY` characters, or the header alone without one. The
 * END search only moves forward, so the pass stays linear however many
 * headers the text repeats.
 */
function redactPemBlocks(text: string): string {
  if (!text.includes("-----BEGIN")) return text;
  const parts: string[] = [];
  let copied = 0;
  let footer: Span | undefined;
  let footersExhausted = false;
  PEM_HEADER.lastIndex = 0;
  let header = PEM_HEADER.exec(text);
  while (header !== null) {
    const headerEnd = header.index + header[0].length;
    // Search again only once the last footer found lies behind this header;
    // successive searches cover disjoint stretches of the text.
    if (
      !footersExhausted &&
      (footer === undefined || footer.start < headerEnd)
    ) {
      footer = nextPemFooter(text, headerEnd);
      footersExhausted = footer === undefined;
    }
    const end =
      footer !== undefined && footer.start - headerEnd <= MAX_PEM_BODY
        ? footer.end
        : headerEnd;
    parts.push(text.slice(copied, header.index), REDACTED);
    copied = end;
    PEM_HEADER.lastIndex = end;
    header = PEM_HEADER.exec(text);
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

/**
 * Redact credential-like strings. Anthropic keys match in their hyphenated
 * form (`sk-ant-api03-…`). A PEM key block is redacted whole, from its
 * BEGIN line through its END line (bounded, so a header without an END
 * line still redacts only the header).
 */
export function sanitizeOutput(text: string): string {
  return redactPemBlocks(text).replace(TOKEN_PATTERN, REDACTED);
}
