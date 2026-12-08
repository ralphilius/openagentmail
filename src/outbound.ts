import type { OutboundAttachmentInput } from "./mailbox";

export function asArray(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim());
  return [];
}

export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function encodeBase64(value: Uint8Array | ArrayBuffer | string): string {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : value;
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function normalizeProviderMessageId(value: string, domain: string): string {
  if (value.startsWith("<") && value.endsWith(">")) return value;
  return `<${value}@${domain}>`;
}

function folded(name: string, value: string): string {
  return `${name}: ${value.replace(/[\r\n]+/g, " ")}`;
}

export function buildRawMessage(input: {
  messageId: string;
  from: string;
  replyTo: string[];
  to: string[];
  cc: string[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  inReplyTo?: string | undefined;
  references: string[];
  headers: Record<string, string>;
  attachments: OutboundAttachmentInput[];
  date: string;
}): string {
  const lines = [
    folded("Message-ID", input.messageId),
    folded("Date", new Date(input.date).toUTCString()),
    folded("From", input.from),
    folded("To", input.to.join(", ")),
  ];
  if (input.cc.length) lines.push(folded("Cc", input.cc.join(", ")));
  if (input.replyTo.length) lines.push(folded("Reply-To", input.replyTo.join(", ")));
  lines.push(folded("Subject", input.subject));
  if (input.inReplyTo) lines.push(folded("In-Reply-To", input.inReplyTo));
  if (input.references.length) lines.push(folded("References", input.references.join(" ")));
  for (const [name, value] of Object.entries(input.headers)) {
    if (!/^(message-id|date|from|to|cc|bcc|subject|reply-to|content-type|mime-version)$/i.test(name)) lines.push(folded(name, value));
  }
  lines.push("MIME-Version: 1.0");

  const text = input.text ?? "";
  const html = input.html;
  const encodeBody = (value: string) => encodeBase64(value).replace(/.{1,76}/g, "$&\r\n").trimEnd();
  let body = "";
  if (input.attachments.length) {
    const boundary = `oam-mixed-${crypto.randomUUID()}`;
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    const parts: string[] = [];
    if (html) {
      const altBoundary = `oam-alt-${crypto.randomUUID()}`;
      parts.push(`--${boundary}\r\nContent-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n--${altBoundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBody(text)}\r\n--${altBoundary}\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBody(html)}\r\n--${altBoundary}--`);
    } else {
      parts.push(`--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBody(text)}`);
    }
    for (const attachment of input.attachments) {
      const disposition = attachment.contentDisposition ?? "attachment";
      const contentId = attachment.contentId ? `\r\nContent-ID: ${attachment.contentId}` : "";
      parts.push(`--${boundary}\r\nContent-Type: ${attachment.contentType}; name="${attachment.filename.replaceAll("\"", "")}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${disposition}; filename="${attachment.filename.replaceAll("\"", "")}"${contentId}\r\n\r\n${encodeBase64(attachment.content).replace(/.{1,76}/g, "$&\r\n").trimEnd()}`);
    }
    body = `${parts.join("\r\n")}\r\n--${boundary}--\r\n`;
  } else if (html) {
    const boundary = `oam-alt-${crypto.randomUUID()}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = `--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBody(text)}\r\n--${boundary}\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodeBody(html)}\r\n--${boundary}--\r\n`;
  } else {
    lines.push('Content-Type: text/plain; charset="utf-8"', "Content-Transfer-Encoding: base64");
    body = `${encodeBody(text)}\r\n`;
  }
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

export function parseOutboundAttachments(value: unknown): { attachments?: OutboundAttachmentInput[]; error?: string } {
  if (value === undefined) return { attachments: [] };
  if (!Array.isArray(value)) return { error: "attachments must be an array" };
  const attachments: OutboundAttachmentInput[] = [];
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== "object") return { error: "each attachment must be an object" };
    const input = item as Record<string, unknown>;
    if (input.url) return { error: "URL-backed attachments are not implemented in the MVP" };
    if (typeof input.content !== "string") return { error: "each attachment requires base64 content" };
    const disposition = input.content_disposition === "inline" ? "inline" : "attachment";
    attachments.push({
      filename: typeof input.filename === "string" && input.filename ? input.filename : `attachment-${index + 1}`,
      contentType: typeof input.content_type === "string" && input.content_type ? input.content_type : "application/octet-stream",
      contentDisposition: disposition,
      ...(typeof input.content_id === "string" ? { contentId: input.content_id } : {}),
      content: decodeBase64(input.content),
    });
  }
  return { attachments };
}
