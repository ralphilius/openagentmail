import { DurableObject } from "cloudflare:workers";
import PostalMime from "postal-mime";
import type { Attachment as ParsedAttachment } from "postal-mime";
import {
  authenticationResults,
  bodyText,
  extractAddress,
  extractReplyText,
  formatAddress,
  formatAddresses,
  headersObject,
  messageIdOrFallback,
  normalizeSubject,
  parseMessageIds,
  previewText,
  validIsoDate,
} from "./mail-utils";
import { nowIso } from "./utils";

type MessageRow = {
  inbox_id: string;
  message_id: string;
  thread_id: string;
  direction: string;
  status: string;
  labels_json: string;
  timestamp: string;
  from_addr: string;
  reply_to_json: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string | null;
  preview: string | null;
  text_body: string | null;
  html_body: string | null;
  extracted_text: string | null;
  extracted_html: string | null;
  in_reply_to: string | null;
  references_json: string;
  headers_json: string;
  authentication_results_json: string | null;
  size: number;
  raw_key: string | null;
  created_at: string;
  updated_at: string;
};

type ThreadRow = {
  thread_id: string;
  labels_json: string;
  timestamp: string;
  received_timestamp: string | null;
  sent_timestamp: string | null;
  senders_json: string;
  recipients_json: string;
  subject: string | null;
  preview: string | null;
  attachments_json: string;
  last_message_id: string;
  message_count: number;
  size: number;
  created_at: string;
  updated_at: string;
};

type AttachmentRow = {
  attachment_id: string;
  message_id: string;
  filename: string | null;
  size: number;
  content_type: string | null;
  content_disposition: string | null;
  content_id: string | null;
  r2_key: string;
  created_at: string;
};

type OutboxRow = {
  event_id: string;
  event_type: string;
  payload_json: string;
  status: string;
  created_at: string;
  sent_at: string | null;
};

export type OutboundAttachmentInput = {
  filename: string;
  contentType: string;
  contentDisposition: "inline" | "attachment";
  contentId?: string | undefined;
  content: ArrayBuffer | Uint8Array | string;
};

export type FinalizeOutboundInput = {
  operationId: string;
  inboxId: string;
  providerMessageId: string;
  threadId: string;
  labels: string[];
  timestamp: string;
  from: string;
  replyTo: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  attachments: OutboundAttachmentInput[];
  inReplyTo?: string | undefined;
  references: string[];
  headers: Record<string, string>;
  raw: string;
};

export type IngestInboundInput = {
  inboxId: string;
  envelopeFrom: string;
  envelopeTo: string;
  rawKey: string;
  rawSize: number;
};


function firstRow<T>(cursor: { toArray(): T[] }): T | null {
  return cursor.toArray()[0] ?? null;
}

function jsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function jsonObject(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function stringArray(value: string | null): string[] {
  return jsonArray(value).filter((item): item is string => typeof item === "string");
}

function attachmentSize(content: ArrayBuffer | Uint8Array | string): number {
  if (typeof content === "string") return new TextEncoder().encode(content).byteLength;
  return content instanceof ArrayBuffer ? content.byteLength : content.byteLength;
}

function attachmentBody(content: ArrayBuffer | Uint8Array | string): ArrayBuffer | Uint8Array | string {
  return content;
}

function serializeAttachment(row: AttachmentRow): Record<string, unknown> {
  return {
    attachment_id: row.attachment_id,
    ...(row.filename ? { filename: row.filename } : {}),
    size: row.size,
    ...(row.content_type ? { content_type: row.content_type } : {}),
    ...(row.content_disposition === "inline" || row.content_disposition === "attachment" ? { content_disposition: row.content_disposition } : {}),
    ...(row.content_id ? { content_id: row.content_id } : {}),
  };
}

export class Mailbox extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
    const version = this.sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one().version;
    if (version < 1) {
      this.sql.exec(`CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        labels_json TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        received_timestamp TEXT,
        sent_timestamp TEXT,
        senders_json TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        subject TEXT,
        normalized_subject TEXT,
        preview TEXT,
        attachments_json TEXT NOT NULL,
        last_message_id TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE messages (
        message_id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        from_addr TEXT NOT NULL,
        reply_to_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        bcc_json TEXT NOT NULL,
        subject TEXT,
        preview TEXT,
        text_body TEXT,
        html_body TEXT,
        extracted_text TEXT,
        extracted_html TEXT,
        in_reply_to TEXT,
        references_json TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        authentication_results_json TEXT,
        size INTEGER NOT NULL,
        raw_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec("CREATE INDEX idx_messages_thread_timestamp ON messages(thread_id, timestamp)");
      this.sql.exec(`CREATE TABLE message_refs (
        ref_message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE attachments (
        attachment_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        filename TEXT,
        size INTEGER NOT NULL,
        content_type TEXT,
        content_disposition TEXT,
        content_id TEXT,
        r2_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
      this.sql.exec("CREATE INDEX idx_attachments_message ON attachments(message_id)");
      this.sql.exec(`CREATE TABLE outbox_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sent_at TEXT
      )`);
      this.sql.exec("CREATE INDEX idx_outbox_status_created ON outbox_events(status, created_at)");
      this.sql.exec(`CREATE TABLE outbound_operations (
        operation_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        thread_id TEXT,
        message_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (1, ?)", nowIso());
    }
  }

  async ingestInbound(input: IngestInboundInput): Promise<{ message: Record<string, unknown>; created: boolean }> {
    const object = await this.env.EMAIL_BUCKET.get(input.rawKey);
    if (!object) throw new Error(`raw object not found: ${input.rawKey}`);
    const raw = await object.arrayBuffer();
    const parsed = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
    const messageId = messageIdOrFallback(parsed.messageId);

    const existing = this.getMessage(messageId);
    if (existing) return { message: existing, created: false };

    const now = nowIso();
    const timestamp = validIsoDate(parsed.date, now);
    const text = parsed.text ?? null;
    const html = parsed.html ?? null;
    const extractedText = extractReplyText(bodyText(parsed));
    const references = parseMessageIds(parsed.references);
    const inReplyTo = parsed.inReplyTo ? messageIdOrFallback(parsed.inReplyTo) : null;
    if (inReplyTo && !references.includes(inReplyTo)) references.push(inReplyTo);

    let threadId: string | null = null;
    for (const reference of [...references].reverse()) {
      const row = firstRow(this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM message_refs WHERE ref_message_id = ?", reference));
      if (row?.thread_id) {
        threadId = row.thread_id;
        break;
      }
    }

    const normalizedSubject = normalizeSubject(parsed.subject);
    if (!threadId && normalizedSubject) {
      const candidates = this.sql.exec<{ thread_id: string; senders_json: string; recipients_json: string }>(
        `SELECT thread_id, senders_json, recipients_json FROM threads
         WHERE normalized_subject = ? ORDER BY timestamp DESC LIMIT 10`,
        normalizedSubject,
      ).toArray();
      const fromAddress = extractAddress(formatAddress(parsed.from) || input.envelopeFrom);
      const recipients = formatAddresses(parsed.to).concat(formatAddresses(parsed.cc)).map(extractAddress);
      threadId = candidates.find((candidate) => {
        const senders = stringArray(candidate.senders_json).map(extractAddress);
        const candidateRecipients = stringArray(candidate.recipients_json).map(extractAddress);
        return candidateRecipients.includes(fromAddress) || recipients.some((recipient) => senders.includes(recipient));
      })?.thread_id ?? null;
    }

    threadId ??= crypto.randomUUID();

    const attachments: Array<{ row: AttachmentRow; content: ArrayBuffer | Uint8Array | string }> = parsed.attachments.map((attachment: ParsedAttachment) => {
      const attachmentId = crypto.randomUUID();
      const key = `attachments/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(messageId)}/${attachmentId}`;
      return {
        content: attachmentBody(attachment.content),
        row: {
          attachment_id: attachmentId,
          message_id: messageId,
          filename: attachment.filename,
          size: attachmentSize(attachment.content),
          content_type: attachment.mimeType || null,
          content_disposition: attachment.disposition === "inline" ? "inline" : "attachment",
          content_id: attachment.contentId ?? null,
          r2_key: key,
          created_at: now,
        },
      };
    });

    for (const attachment of attachments) {
      await this.env.EMAIL_BUCKET.put(attachment.row.r2_key, attachment.content, {
        httpMetadata: {
          contentType: attachment.row.content_type ?? "application/octet-stream",
          ...(attachment.row.content_disposition && attachment.row.filename ? { contentDisposition: `${attachment.row.content_disposition}; filename="${attachment.row.filename.replaceAll("\"", "")}"` } : {}),
        },
      });
    }

    const from = formatAddress(parsed.from) || input.envelopeFrom;
    const to = formatAddresses(parsed.to);
    const cc = formatAddresses(parsed.cc);
    const bcc = formatAddresses(parsed.bcc);
    const replyTo = formatAddresses(parsed.replyTo);
    const preview = previewText(bodyText(parsed));
    const headers = headersObject(parsed.headers);
    const authResults = authenticationResults(parsed.headers);

    const messageRow: MessageRow = {
      message_id: messageId,
      inbox_id: input.inboxId,
      thread_id: threadId,
      direction: "inbound",
      status: "received",
      labels_json: JSON.stringify(["received"]),
      timestamp,
      from_addr: from,
      reply_to_json: JSON.stringify(replyTo),
      to_json: JSON.stringify(to.length ? to : [input.envelopeTo]),
      cc_json: JSON.stringify(cc),
      bcc_json: JSON.stringify(bcc),
      subject: parsed.subject ?? null,
      preview,
      text_body: text,
      html_body: html,
      extracted_text: extractedText,
      extracted_html: html,
      in_reply_to: inReplyTo,
      references_json: JSON.stringify(references),
      headers_json: JSON.stringify(headers),
      authentication_results_json: Object.keys(authResults).length ? JSON.stringify(authResults) : null,
      size: input.rawSize,
      raw_key: input.rawKey,
      created_at: now,
      updated_at: now,
    };

    this.ctx.storage.transactionSync(() => {
      this.insertMessage(messageRow);
      this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", messageId, threadId);
      for (const reference of references) {
        this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", reference, threadId);
      }
      for (const attachment of attachments) {
        this.sql.exec(
          `INSERT INTO attachments (
            attachment_id, message_id, filename, size, content_type, content_disposition, content_id, r2_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attachment.row.attachment_id,
          attachment.row.message_id,
          attachment.row.filename,
          attachment.row.size,
          attachment.row.content_type,
          attachment.row.content_disposition,
          attachment.row.content_id,
          attachment.row.r2_key,
          attachment.row.created_at,
        );
      }
      this.recomputeThread(threadId);
      const serialized = this.serializeMessage(messageRow, attachments.map((item) => item.row));
      const eventId = crypto.randomUUID();
      const event = {
        type: "event",
        event_type: "message.received",
        event_id: eventId,
        message: serialized,
      };
      this.insertOutboxEvent(eventId, "message.received", event, now);
    });

    await this.ctx.storage.setAlarm(Date.now() + 100);
    const message = this.getMessage(messageId);
    if (!message) throw new Error("message missing after ingest");
    return { message, created: true };
  }

  insertMessage(row: MessageRow): void {
    this.sql.exec(
      `INSERT INTO messages (
        message_id, inbox_id, thread_id, direction, status, labels_json, timestamp, from_addr,
        reply_to_json, to_json, cc_json, bcc_json, subject, preview, text_body, html_body,
        extracted_text, extracted_html, in_reply_to, references_json, headers_json,
        authentication_results_json, size, raw_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.message_id,
      row.inbox_id,
      row.thread_id,
      row.direction,
      row.status,
      row.labels_json,
      row.timestamp,
      row.from_addr,
      row.reply_to_json,
      row.to_json,
      row.cc_json,
      row.bcc_json,
      row.subject,
      row.preview,
      row.text_body,
      row.html_body,
      row.extracted_text,
      row.extracted_html,
      row.in_reply_to,
      row.references_json,
      row.headers_json,
      row.authentication_results_json,
      row.size,
      row.raw_key,
      row.created_at,
      row.updated_at,
    );
  }

  insertOutboxEvent(eventId: string, eventType: string, payload: unknown, createdAt: string): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO outbox_events (event_id, event_type, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?)",
      eventId,
      eventType,
      JSON.stringify(payload),
      "pending",
      createdAt,
    );
  }

  recomputeThread(threadId: string): void {
    const messages = this.sql.exec<MessageRow>(
      "SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC, created_at ASC",
      threadId,
    ).toArray();
    if (!messages.length) return;
    const first = messages[0]!;
    const last = messages[messages.length - 1]!;
    const senders = [...new Set(messages.map((message) => message.from_addr).filter(Boolean))];
    const recipients = [...new Set(messages.flatMap((message) => [
      ...stringArray(message.to_json),
      ...stringArray(message.cc_json),
      ...stringArray(message.bcc_json),
    ]))];
    const labels = [...new Set(messages.flatMap((message) => stringArray(message.labels_json)))];
    const attachments = this.sql.exec<AttachmentRow>(
      `SELECT attachments.* FROM attachments
       JOIN messages ON messages.message_id = attachments.message_id
       WHERE messages.thread_id = ?`,
      threadId,
    ).toArray().map(serializeAttachment);
    const received = [...messages].reverse().find((message) => message.direction === "inbound");
    const sent = [...messages].reverse().find((message) => message.direction === "outbound");
    const size = messages.reduce((sum, message) => sum + message.size, 0);
    const existing = firstRow(this.sql.exec<{ created_at: string }>("SELECT created_at FROM threads WHERE thread_id = ?", threadId));
    this.sql.exec(
      `INSERT INTO threads (
        thread_id, labels_json, timestamp, received_timestamp, sent_timestamp, senders_json,
        recipients_json, subject, normalized_subject, preview, attachments_json, last_message_id,
        message_count, size, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        labels_json = excluded.labels_json,
        timestamp = excluded.timestamp,
        received_timestamp = excluded.received_timestamp,
        sent_timestamp = excluded.sent_timestamp,
        senders_json = excluded.senders_json,
        recipients_json = excluded.recipients_json,
        subject = excluded.subject,
        normalized_subject = excluded.normalized_subject,
        preview = excluded.preview,
        attachments_json = excluded.attachments_json,
        last_message_id = excluded.last_message_id,
        message_count = excluded.message_count,
        size = excluded.size,
        updated_at = excluded.updated_at`,
      threadId,
      JSON.stringify(labels),
      last.timestamp,
      received?.timestamp ?? null,
      sent?.timestamp ?? null,
      JSON.stringify(senders),
      JSON.stringify(recipients),
      first.subject,
      normalizeSubject(first.subject ?? undefined),
      last.preview,
      JSON.stringify(attachments),
      last.message_id,
      messages.length,
      size,
      existing?.created_at ?? first.created_at,
      nowIso(),
    );
  }

  serializeMessage(row: MessageRow, attachmentRows?: AttachmentRow[]): Record<string, unknown> {
    const attachments = (attachmentRows ?? this.sql.exec<AttachmentRow>(
      "SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC, attachment_id ASC",
      row.message_id,
    ).toArray()).map(serializeAttachment);
    return {
      inbox_id: row.inbox_id,
      thread_id: row.thread_id,
      message_id: row.message_id,
      labels: stringArray(row.labels_json),
      timestamp: row.timestamp,
      from: row.from_addr,
      ...(stringArray(row.reply_to_json).length ? { reply_to: stringArray(row.reply_to_json) } : {}),
      to: stringArray(row.to_json),
      ...(stringArray(row.cc_json).length ? { cc: stringArray(row.cc_json) } : {}),
      ...(stringArray(row.bcc_json).length ? { bcc: stringArray(row.bcc_json) } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.preview ? { preview: row.preview } : {}),
      ...(row.text_body !== null ? { text: row.text_body } : {}),
      ...(row.html_body !== null ? { html: row.html_body } : {}),
      ...(row.extracted_text !== null ? { extracted_text: row.extracted_text } : {}),
      ...(row.extracted_html !== null ? { extracted_html: row.extracted_html } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(row.in_reply_to ? { in_reply_to: row.in_reply_to } : {}),
      ...(stringArray(row.references_json).length ? { references: stringArray(row.references_json) } : {}),
      ...(jsonObject(row.headers_json) ? { headers: jsonObject(row.headers_json) } : {}),
      ...(jsonObject(row.authentication_results_json ?? null) ? { authentication_results: jsonObject(row.authentication_results_json ?? null) } : {}),
      size: row.size,
      updated_at: row.updated_at,
      created_at: row.created_at,
    };
  }

  serializeMessageItem(row: MessageRow): Record<string, unknown> {
    const full = this.serializeMessage(row);
    delete full.text;
    delete full.html;
    delete full.extracted_text;
    delete full.extracted_html;
    return full;
  }


  listMessages(options: { limit?: number | undefined; pageToken?: string | undefined; ascending?: boolean | undefined }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const direction = options.ascending ? "ASC" : "DESC";
    const rows = this.sql.exec<MessageRow>(
      `SELECT * FROM messages ORDER BY timestamp ${direction}, created_at ${direction} LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      count: page.length,
      limit,
      ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
      messages: page.map((row) => this.serializeMessageItem(row)),
    };
  }

  getMessage(messageId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE message_id = ?", messageId));
    return row ? this.serializeMessage(row) : null;
  }


  listThreads(options: { limit?: number | undefined; pageToken?: string | undefined; ascending?: boolean | undefined }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const direction = options.ascending ? "ASC" : "DESC";
    const rows = this.sql.exec<ThreadRow & { normalized_subject: string | null }>(
      `SELECT * FROM threads ORDER BY timestamp ${direction}, thread_id ${direction} LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      count: page.length,
      limit,
      ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
      threads: page.map((row) => this.serializeThread(row, false)),
    };
  }

  getThread(threadId: string, options: { limit?: number | undefined; pageToken?: string | undefined }): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<ThreadRow & { normalized_subject: string | null }>("SELECT * FROM threads WHERE thread_id = ?", threadId));
    if (!row) return null;
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const messages = this.sql.exec<MessageRow>(
      "SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC, created_at ASC LIMIT ? OFFSET ?",
      threadId,
      limit + 1,
      offset,
    ).toArray();
    const page = messages.slice(0, limit);
    return {
      ...this.serializeThread(row, true),
      count: page.length,
      limit,
      ...(messages.length > limit ? { next_page_token: String(offset + limit) } : {}),
      messages: page.map((message) => this.serializeMessageItem(message)),
    };
  }

  serializeThread(row: ThreadRow & { normalized_subject?: string | null }, full: boolean): Record<string, unknown> {
    const firstMessage = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC LIMIT 1", row.thread_id));
    return {
      inbox_id: firstMessage?.inbox_id ?? "",
      thread_id: row.thread_id,
      labels: stringArray(row.labels_json),
      timestamp: row.timestamp,
      ...(row.received_timestamp ? { received_timestamp: row.received_timestamp } : {}),
      ...(row.sent_timestamp ? { sent_timestamp: row.sent_timestamp } : {}),
      senders: stringArray(row.senders_json),
      recipients: stringArray(row.recipients_json),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.preview ? { preview: row.preview } : {}),
      ...(jsonArray(row.attachments_json).length ? { attachments: jsonArray(row.attachments_json) } : {}),
      last_message_id: row.last_message_id,
      message_count: row.message_count,
      size: row.size,
      updated_at: row.updated_at,
      created_at: row.created_at,
    };
  }

  async finalizeOutbound(input: FinalizeOutboundInput): Promise<Record<string, unknown>> {
    const existing = this.getMessage(input.providerMessageId);
    if (existing) return existing;
    const now = nowIso();
    const rawKey = `raw/outbound/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(input.providerMessageId)}.eml`;
    await this.env.EMAIL_BUCKET.put(rawKey, input.raw, { httpMetadata: { contentType: "message/rfc822" } });

    const attachments: AttachmentRow[] = [];
    for (const attachment of input.attachments) {
      const attachmentId = crypto.randomUUID();
      const r2Key = `attachments/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(input.providerMessageId)}/${attachmentId}`;
      await this.env.EMAIL_BUCKET.put(r2Key, attachment.content, {
        httpMetadata: { contentType: attachment.contentType },
      });
      attachments.push({
        attachment_id: attachmentId,
        message_id: input.providerMessageId,
        filename: attachment.filename,
        size: attachmentSize(attachment.content),
        content_type: attachment.contentType,
        content_disposition: attachment.contentDisposition,
        content_id: attachment.contentId ?? null,
        r2_key: r2Key,
        created_at: now,
      });
    }

    const text = input.text ?? null;
    const html = input.html ?? null;
    const row: MessageRow = {
      message_id: input.providerMessageId,
      inbox_id: input.inboxId,
      thread_id: input.threadId,
      direction: "outbound",
      status: "sent",
      labels_json: JSON.stringify([...new Set(["sent", ...input.labels])]),
      timestamp: input.timestamp,
      from_addr: input.from,
      reply_to_json: JSON.stringify(input.replyTo),
      to_json: JSON.stringify(input.to),
      cc_json: JSON.stringify(input.cc),
      bcc_json: JSON.stringify(input.bcc),
      subject: input.subject,
      preview: previewText(input.text ?? (input.html ? input.html.replace(/<[^>]+>/g, "") : "")),
      text_body: text,
      html_body: html,
      extracted_text: text,
      extracted_html: html,
      in_reply_to: input.inReplyTo ?? null,
      references_json: JSON.stringify(input.references),
      headers_json: JSON.stringify(input.headers),
      authentication_results_json: null,
      size: new TextEncoder().encode(input.raw).byteLength,
      raw_key: rawKey,
      created_at: now,
      updated_at: now,
    };

    this.ctx.storage.transactionSync(() => {
      this.insertMessage(row);
      this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", row.message_id, row.thread_id);
      for (const reference of input.references) {
        this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", reference, row.thread_id);
      }
      for (const attachment of attachments) {
        this.sql.exec(
          `INSERT INTO attachments (attachment_id, message_id, filename, size, content_type, content_disposition, content_id, r2_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attachment.attachment_id,
          attachment.message_id,
          attachment.filename,
          attachment.size,
          attachment.content_type,
          attachment.content_disposition,
          attachment.content_id,
          attachment.r2_key,
          attachment.created_at,
        );
      }
      this.recomputeThread(row.thread_id);
      this.sql.exec(
        "UPDATE outbound_operations SET status = 'sent', message_id = ?, updated_at = ? WHERE operation_id = ?",
        row.message_id,
        now,
        input.operationId,
      );
      const eventId = crypto.randomUUID();
      this.insertOutboxEvent(eventId, "message.sent", {
        type: "event",
        event_type: "message.sent",
        event_id: eventId,
        send: {
          inbox_id: input.inboxId,
          thread_id: input.threadId,
          message_id: input.providerMessageId,
          timestamp: input.timestamp,
          recipients: [...input.to, ...input.cc, ...input.bcc].map(extractAddress),
        },
      }, now);
    });
    await this.ctx.storage.setAlarm(Date.now() + 100);
    const message = this.getMessage(input.providerMessageId);
    if (!message) throw new Error("outbound message missing after finalize");
    return message;
  }

  recordOutboundOperation(operationId: string, request: unknown, threadId: string): void {
    const now = nowIso();
    this.sql.exec(
      "INSERT OR IGNORE INTO outbound_operations (operation_id, status, request_json, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      operationId,
      "sending",
      JSON.stringify(request),
      threadId,
      now,
      now,
    );
  }

  getRawMessage(messageId: string): { message_id: string; raw_key: string; size: number } | null {
    const row = firstRow(this.sql.exec<{ message_id: string; raw_key: string | null; size: number }>(
      "SELECT message_id, raw_key, size FROM messages WHERE message_id = ?",
      messageId,
    ));
    if (!row?.raw_key) return null;
    return { message_id: row.message_id, raw_key: row.raw_key, size: row.size };
  }

  getAttachment(messageId: string, attachmentId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<AttachmentRow>(
      "SELECT * FROM attachments WHERE message_id = ? AND attachment_id = ?",
      messageId,
      attachmentId,
    ));
    if (!row) return null;
    return { ...serializeAttachment(row), r2_key: row.r2_key };
  }

  async recordDelivery(input: { messageId: string; eventType: string; timestamp: string; recipient?: string | undefined }): Promise<void> {
    const row = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE message_id = ?", input.messageId));
    if (!row) return;
    const eventLabel = input.eventType.replace("message.", "");
    const labels = [...new Set([...stringArray(row.labels_json), eventLabel])];
    const now = nowIso();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE messages SET status = ?, labels_json = ?, updated_at = ? WHERE message_id = ?", eventLabel, JSON.stringify(labels), now, input.messageId);
      this.recomputeThread(row.thread_id);
      const eventId = crypto.randomUUID();
      const key = input.eventType === "message.delivered" ? "delivery" : input.eventType === "message.bounced" ? "bounce" : input.eventType === "message.complained" ? "complaint" : "reject";
      this.insertOutboxEvent(eventId, input.eventType, {
        type: "event",
        event_type: input.eventType,
        event_id: eventId,
        [key]: {
          inbox_id: row.inbox_id,
          thread_id: row.thread_id,
          message_id: row.message_id,
          timestamp: input.timestamp,
          recipients: input.recipient ? [input.recipient] : stringArray(row.to_json).map(extractAddress),
        },
      }, now);
    });
    await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  async alarm(): Promise<void> {
    await this.drainOutbox();
  }

  async drainOutbox(): Promise<void> {
    const rows = this.sql.exec<OutboxRow>(
      "SELECT * FROM outbox_events WHERE status = 'pending' ORDER BY created_at ASC LIMIT 10",
    ).toArray();
    if (!rows.length) return;
    await this.env.EVENT_QUEUE.sendBatch(rows.map((row) => ({
      body: JSON.parse(row.payload_json) as Record<string, unknown>,
      contentType: "json" as const,
    })));
    const sentAt = nowIso();
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        this.sql.exec("UPDATE outbox_events SET status = 'sent', sent_at = ? WHERE event_id = ?", sentAt, row.event_id);
      }
    });
    const remaining = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_events WHERE status = 'pending'").one().count;
    if (remaining > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }
}
