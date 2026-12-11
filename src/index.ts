import { Hono } from "hono";
import { authenticate, findInbox, findInboxByClientId, generateUsername, serializeInbox, type InboxRow } from "./control-plane";
import { controlPlaneDb } from "./control-plane-client";
import { ControlPlane } from "./control-plane-do";
import { Mailbox, type OutboundAttachmentInput } from "./mailbox";
import { handleMcpRequest } from "./mcp";
import { asArray, buildRawMessage, normalizeProviderMessageId, parseOutboundAttachments } from "./outbound";
import { apiError, isValidEmail, jsonResponse, normalizeEmail, extractEmailAddress, nowIso, sha256HexBytes, hmacSha256Hex, hmacSha256Base64, randomToken } from "./utils";

type Variables = {
  organizationId: string;
};

export { ControlPlane, Mailbox };

const app = new Hono<{ Variables: Variables }>();

function mailbox(env: Env, inboxId: string): DurableObjectStub<Mailbox> {
  return env.MAILBOX.get(env.MAILBOX.idFromName(inboxId.toLowerCase())) as DurableObjectStub<Mailbox>;
}

function pathValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type PreparedSend = {
  inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>;
  input: Record<string, unknown>;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  labels: string[];
  headers: Record<string, string>;
  attachments: OutboundAttachmentInput[];
};

function senderAddress(inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>): string {
  return inbox.display_name ? `${inbox.display_name} <${inbox.email}>` : inbox.email;
}

function withSignature(inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>, text: string | undefined, html: string | undefined): { text?: string; html?: string } {
  let signature: { text?: string; html?: string } | undefined;
  try {
    signature = inbox.signature_json ? JSON.parse(inbox.signature_json) as { text?: string; html?: string } : undefined;
  } catch {
    signature = undefined;
  }
  if (!signature?.text) return { ...(text !== undefined ? { text } : {}), ...(html !== undefined ? { html } : {}) };
  const nextText = text !== undefined && !text.includes(signature.text) ? `${text}\n\n${signature.text}` : text;
  const htmlSignature = signature.html ?? signature.text.replace(/\n/g, "<br>");
  const nextHtml = html !== undefined && !html.includes(htmlSignature) ? `${html}${htmlSignature}` : html;
  return { ...(nextText !== undefined ? { text: nextText } : {}), ...(nextHtml !== undefined ? { html: nextHtml } : {}) };
}

async function parseSendRequest(c: { req: { json(): Promise<unknown> } }, inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>): Promise<PreparedSend | Response> {
  let input: Record<string, unknown>;
  try {
    input = await c.req.json() as Record<string, unknown>;
  } catch {
    return apiError(400, "invalid_json", "Request body must be valid JSON.");
  }
  if (input.track_opens === true) {
    return apiError(501, "track_opens_unsupported", "Open tracking is not implemented by the OpenAgentMail MVP.", "Omit track_opens.");
  }
  const to = asArray(input.to);
  const cc = asArray(input.cc);
  const bcc = asArray(input.bcc);
  if (to.length + cc.length + bcc.length > 50) return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
  const parsedAttachments = parseOutboundAttachments(input.attachments);
  if (parsedAttachments.error) return apiError(400, "invalid_attachment", parsedAttachments.error);
  const headers = input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)
    ? Object.fromEntries(Object.entries(input.headers as Record<string, unknown>).filter(([, value]) => typeof value === "string") as Array<[string, string]>)
    : {};
  return {
    inbox,
    input,
    to,
    cc,
    bcc,
    replyTo: asArray(input.reply_to),
    labels: asArray(input.labels),
    headers,
    attachments: parsedAttachments.attachments ?? [],
  };
}

async function sendPrepared(env: Env, prepared: PreparedSend, threading: { threadId: string; inReplyTo?: string; references: string[]; subject: string }): Promise<Response> {
  if (!prepared.to.length && !prepared.cc.length && !prepared.bcc.length) return apiError(400, "missing_recipients", "At least one to, cc, or bcc recipient is required.");
  const operationId = crypto.randomUUID();
  const timestamp = nowIso();
  const stub = mailbox(env, prepared.inbox.inbox_id);
  const bodies = withSignature(
    prepared.inbox,
    typeof prepared.input.text === "string" ? prepared.input.text : undefined,
    typeof prepared.input.html === "string" ? prepared.input.html : undefined,
  );
  const requestRecord = { input: prepared.input, threading };
  await stub.recordOutboundOperation(operationId, requestRecord, threading.threadId);

  const sendPayload = {
    ...(prepared.to.length ? { to: prepared.to } : {}),
    ...(prepared.cc.length ? { cc: prepared.cc } : {}),
    ...(prepared.bcc.length ? { bcc: prepared.bcc } : {}),
    from: prepared.inbox.display_name ? { email: prepared.inbox.email, name: prepared.inbox.display_name } : prepared.inbox.email,
    subject: threading.subject,
    ...(prepared.replyTo.length ? { replyTo: prepared.replyTo[0]! } : {}),
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    ...(prepared.attachments.length ? {
      attachments: prepared.attachments.map((attachment) => ({
        filename: attachment.filename,
        type: attachment.contentType,
        disposition: attachment.contentDisposition,
        ...(attachment.contentDisposition === "inline" ? { contentId: attachment.contentId ?? attachment.filename } : {}),
        content: attachment.content,
      })),
    } : {}),
    headers: {
      ...prepared.headers,
      ...(threading.inReplyTo ? { "In-Reply-To": threading.inReplyTo } : {}),
      ...(threading.references.length ? { References: threading.references.join(" ") } : {}),
    },
  };

  let result: EmailSendResult;
  try {
    result = await env.EMAIL.send(sendPayload as EmailMessageBuilder);
  } catch (error) {
    return apiError(502, "email_send_failed", error instanceof Error ? error.message : "Cloudflare Email Service rejected the send.");
  }

  const providerMessageId = normalizeProviderMessageId(result.messageId, env.DEPLOYMENT_DOMAIN);
  const from = senderAddress(prepared.inbox);
  const raw = buildRawMessage({
    messageId: providerMessageId,
    from,
    replyTo: prepared.replyTo,
    to: prepared.to,
    cc: prepared.cc,
    subject: threading.subject,
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    ...(threading.inReplyTo ? { inReplyTo: threading.inReplyTo } : {}),
    references: threading.references,
    headers: prepared.headers,
    attachments: prepared.attachments,
    date: timestamp,
  });
  await stub.finalizeOutbound({
    operationId,
    inboxId: prepared.inbox.inbox_id,
    providerMessageId,
    threadId: threading.threadId,
    labels: prepared.labels,
    timestamp,
    from,
    replyTo: prepared.replyTo,
    to: prepared.to,
    cc: prepared.cc,
    bcc: prepared.bcc,
    subject: threading.subject,
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    attachments: prepared.attachments,
    ...(threading.inReplyTo ? { inReplyTo: threading.inReplyTo } : {}),
    references: threading.references,
    headers: prepared.headers,
    raw,
  });
  await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO outbound_index (provider_message_id, inbox_id, operation_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(providerMessageId, prepared.inbox.inbox_id, operationId, timestamp).run();
  return jsonResponse({ message_id: providerMessageId, thread_id: threading.threadId });
}

async function requireInbox(env: Env, organizationId: string, inboxId: string) {
  const row = await findInbox(env, inboxId);
  if (!row || row.organization_id !== organizationId) return null;
  return row;
}

app.use("/v0/*", async (c, next) => {
  if (c.req.path.startsWith("/v0/downloads/")) return next();
  const auth = await authenticate(c.req.raw, c.env as Env);
  if (!auth) {
    return apiError(401, "unauthenticated", "A valid bearer API key is required.", "Set Authorization: Bearer <api key>.");
  }
  c.set("organizationId", auth.organizationId);
  await next();
});

async function signedDownload(env: Env, kind: "raw" | "attachment", inboxId: string, messageId: string, attachmentId = ""): Promise<{ download_url: string; expires_at: string }> {
  const expires = Math.floor(Date.now() / 1000) + 15 * 60;
  const canonical = [kind, inboxId, messageId, attachmentId, String(expires)].join("\n");
  const signature = await hmacSha256Hex(env.INTERNAL_SIGNING_SECRET ?? env.ROOT_API_KEY ?? "local-development-secret", canonical);
  const base = (env.PUBLIC_BASE_URL ?? "http://localhost:8787").replace(/\/$/, "");
  const extra = kind === "attachment" ? `/${encodeURIComponent(attachmentId)}` : "";
  return {
    download_url: `${base}/v0/downloads/${kind}/${encodeURIComponent(inboxId)}/${encodeURIComponent(messageId)}${extra}?expires=${expires}&signature=${signature}`,
    expires_at: new Date(expires * 1000).toISOString(),
  };
}

async function validateSignedDownload(env: Env, c: { req: { path: string; query(name: string): string | undefined } }, kind: "raw" | "attachment", inboxId: string, messageId: string, attachmentId = ""): Promise<boolean> {
  const expires = c.req.query("expires") ?? "";
  const signature = c.req.query("signature") ?? "";
  if (!expires || !signature || Number(expires) * 1000 < Date.now()) return false;
  const canonical = [kind, inboxId, messageId, attachmentId, expires].join("\n");
  const expected = await hmacSha256Hex(env.INTERNAL_SIGNING_SECRET ?? env.ROOT_API_KEY ?? "local-development-secret", canonical);
  return expected === signature;
}

function serializeWebhook(row: Record<string, unknown>, includeSecret = false): Record<string, unknown> {
  return {
    webhook_id: row.webhook_id,
    url: row.url,
    event_types: JSON.parse(String(row.event_types_json ?? "[]")),
    ...(row.inbox_ids_json ? { inbox_ids: JSON.parse(String(row.inbox_ids_json)) } : {}),
    enabled: Boolean(row.enabled),
    ...(includeSecret ? { secret: row.secret } : {}),
    ...(row.client_id ? { client_id: row.client_id } : {}),
    ...(row.metadata_json ? { metadata: JSON.parse(String(row.metadata_json)) } : {}),
    updated_at: row.updated_at,
    created_at: row.created_at,
  };
}

function eventInboxId(event: Record<string, unknown>): string | null {
  for (const key of ["message", "send", "delivery", "bounce", "complaint", "reject"]) {
    const child = event[key];
    if (child && typeof child === "object" && typeof (child as Record<string, unknown>).inbox_id === "string") return (child as Record<string, unknown>).inbox_id as string;
  }
  return null;
}

async function insertEventAndDeliveries(env: Env, event: Record<string, unknown>): Promise<void> {
  const eventId = String(event.event_id);
  const eventType = String(event.event_type);
  const inboxId = eventInboxId(event);
  const now = nowIso();
  await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO events (event_id, organization_id, event_type, inbox_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(eventId, env.DEFAULT_ORGANIZATION_ID, eventType, inboxId, JSON.stringify(event), now).run();
  const webhooks = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND enabled = 1").bind(env.DEFAULT_ORGANIZATION_ID).all<Record<string, unknown>>();
  const matches = (webhooks.results ?? []).filter((webhook) => {
    const eventTypes = JSON.parse(String(webhook.event_types_json ?? "[]")) as string[];
    const inboxIds = webhook.inbox_ids_json ? JSON.parse(String(webhook.inbox_ids_json)) as string[] : null;
    return eventTypes.includes(eventType) && (!inboxIds?.length || (inboxId !== null && inboxIds.includes(inboxId)));
  });
  if (!matches.length) return;
  const deliveries = matches.map((webhook) => ({ delivery_id: crypto.randomUUID(), webhook_id: String(webhook.webhook_id) }));
  for (const delivery of deliveries) {
    await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO webhook_deliveries (delivery_id, webhook_id, event_id, status, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)")
      .bind(delivery.delivery_id, delivery.webhook_id, eventId, "pending", now, now).run();
  }
  await env.WEBHOOK_QUEUE.sendBatch(deliveries.map((delivery) => ({ body: { delivery_id: delivery.delivery_id }, contentType: "json" as const })));
}

async function deliverWebhook(env: Env, deliveryId: string): Promise<"success" | "missing"> {
  const row = await controlPlaneDb(env).prepare(`SELECT webhook_deliveries.*, webhooks.url, webhooks.secret, webhooks.custom_headers_json, events.payload_json
    FROM webhook_deliveries
    JOIN webhooks ON webhooks.webhook_id = webhook_deliveries.webhook_id
    JOIN events ON events.event_id = webhook_deliveries.event_id
    WHERE webhook_deliveries.delivery_id = ?`).bind(deliveryId).first<Record<string, unknown>>();
  if (!row || row.status === "success") return "missing";
  const payload = String(row.payload_json);
  const event = JSON.parse(payload) as Record<string, unknown>;
  const timestamp = Math.floor(Date.now() / 1000);
  const secret = String(row.secret);
  const signature = await hmacSha256Base64(secret, `${String(event.event_id)}.${timestamp}.${payload}`);
  const customHeaders = row.custom_headers_json ? JSON.parse(String(row.custom_headers_json)) as Record<string, string> : {};
  const headers = new Headers({
    "content-type": "application/json",
    "svix-id": String(event.event_id),
    "svix-timestamp": String(timestamp),
    "svix-signature": `v1,${signature}`,
    "user-agent": "OpenAgentMail-Webhook/0.1",
  });
  for (const [name, value] of Object.entries(customHeaders)) headers.set(name, value);
  const now = nowIso();
  try {
    const response = await fetch(String(row.url), { method: "POST", headers, body: payload });
    const responseText = (await response.text()).slice(0, 4000);
    if (!response.ok) throw new Error(`webhook endpoint returned ${response.status}: ${responseText}`);
    await controlPlaneDb(env).prepare("UPDATE webhook_deliveries SET status = 'success', attempts = attempts + 1, response_status = ?, response_body = ?, last_attempt_at = ?, updated_at = ? WHERE delivery_id = ?")
      .bind(response.status, responseText, now, now, deliveryId).run();
    return "success";
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 4000) : "delivery failed";
    await controlPlaneDb(env).prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = attempts + 1, last_error = ?, last_attempt_at = ?, updated_at = ? WHERE delivery_id = ?")
      .bind(message, now, now, deliveryId).run();
    throw error;
  }
}

app.get("/v0/inboxes", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 100);
  const offset = Math.max(Number(c.req.query("page_token") ?? 0) || 0, 0);
  const result = await controlPlaneDb(env).prepare(
    `SELECT * FROM inboxes WHERE organization_id = ?
     ORDER BY created_at DESC, inbox_id DESC LIMIT ? OFFSET ?`,
  ).bind(organizationId, limit + 1, offset).all<InboxRow>();
  const rows = result.results ?? [];
  const page = rows.slice(0, limit);
  return jsonResponse({
    count: page.length,
    limit,
    ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
    inboxes: page.map((row) => serializeInbox(row, env.DEFAULT_POD_ID)),
  });
});

app.post("/v0/inboxes", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return apiError(400, "invalid_json", "Request body must be valid JSON.");
  }

  const clientId = typeof body.client_id === "string" && body.client_id ? body.client_id : null;
  if (clientId) {
    const existing = await findInboxByClientId(env, organizationId, clientId);
    if (existing) return jsonResponse(serializeInbox(existing, env.DEFAULT_POD_ID));
  }

  const deploymentDomain = env.DEPLOYMENT_DOMAIN.toLowerCase();
  const domain = typeof body.domain === "string" && body.domain ? body.domain.toLowerCase() : deploymentDomain;
  if (domain !== deploymentDomain) {
    return apiError(422, "domain_not_available", "This deployment can create inboxes only on its configured deployment domain.", `Use domain ${deploymentDomain} or omit domain.`);
  }

  const username = typeof body.username === "string" && body.username ? body.username.toLowerCase() : generateUsername();
  if (!/^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/.test(username)) {
    return apiError(400, "invalid_username", "Username must contain only lowercase letters, numbers, dots, underscores, and hyphens.");
  }

  const email = normalizeEmail(`${username}@${domain}`);
  if (!isValidEmail(email)) {
    return apiError(400, "invalid_email", "The requested inbox address is not valid.");
  }

  const now = nowIso();
  const signature = body.signature && typeof body.signature === "object" ? JSON.stringify(body.signature) : null;
  const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? JSON.stringify(body.metadata) : null;
  const status = typeof body.status === "string" ? body.status : null;
  if (status && !["active", "inactive", "deactivated"].includes(status)) {
    return apiError(400, "invalid_status", "Status must be active, inactive, or deactivated.");
  }

  try {
    await controlPlaneDb(env).prepare(
      `INSERT INTO inboxes (
        inbox_id, organization_id, email, display_name, client_id, status,
        deactivate_at, signature_json, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      email,
      organizationId,
      email,
      typeof body.display_name === "string" ? body.display_name : null,
      clientId,
      status === "active" ? null : status,
      typeof body.deactivate_at === "string" ? body.deactivate_at : null,
      signature,
      metadata,
      now,
      now,
    ).run();
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      return apiError(422, "inbox_already_exists", "An inbox with this address already exists.");
    }
    throw error;
  }

  const row = await findInbox(env, email);
  if (!row) return apiError(500, "inbox_creation_failed", "The inbox could not be read after creation.");
  return jsonResponse(serializeInbox(row, env.DEFAULT_POD_ID));
});

app.get("/v0/inboxes/:inbox_id", async (c) => {
  const env = c.env as Env;
  const row = await findInbox(env, decodeURIComponent(c.req.param("inbox_id")));
  if (!row || row.organization_id !== c.get("organizationId")) {
    return apiError(404, "inbox_not_found", "The inbox does not exist.");
  }
  return jsonResponse(serializeInbox(row, env.DEFAULT_POD_ID));
});

app.get("/v0/inboxes/:inbox_id/messages", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const result = await mailbox(env, inbox.inbox_id).listMessages({
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
    ascending: c.req.query("ascending") === "true",
  });
  return jsonResponse(result);
});

app.post("/v0/inboxes/:inbox_id/messages/send", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  if (inbox.status === "deactivated") return apiError(403, "inbox_deactivated", "The inbox is deactivated.");
  const prepared = await parseSendRequest(c, inbox);
  if (prepared instanceof Response) return prepared;
  const subject = typeof prepared.input.subject === "string" ? prepared.input.subject : "";
  return sendPrepared(env, prepared, { threadId: crypto.randomUUID(), references: [], subject });
});

app.post("/v0/inboxes/:inbox_id/messages/:message_id/reply", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  if (inbox.status === "deactivated") return apiError(403, "inbox_deactivated", "The inbox is deactivated.");
  const stub = mailbox(env, inbox.inbox_id);
  const original = await stub.getMessage(messageId) as Record<string, unknown> | null;
  if (!original) return apiError(404, "message_not_found", "The message does not exist.");
  const prepared = await parseSendRequest(c, inbox);
  if (prepared instanceof Response) return prepared;
  if (!prepared.to.length && !prepared.cc.length && !prepared.bcc.length) {
    prepared.to = [extractEmailAddress(String(original.from))];
    if (prepared.input.reply_all === true) {
      const others = [...(original.to as string[] | undefined ?? []), ...(original.cc as string[] | undefined ?? [])]
        .map((address) => extractEmailAddress(address))
        .filter((address) => address !== inbox.email);
      prepared.cc = [...new Set(others)];
    }
  }
  const originalSubject = typeof original.subject === "string" ? original.subject : "";
  const subject = /^re\s*:/i.test(originalSubject) ? originalSubject : `Re: ${originalSubject}`;
  const references = [...new Set([...(original.references as string[] | undefined ?? []), messageId])];
  return sendPrepared(env, prepared, {
    threadId: String(original.thread_id),
    inReplyTo: messageId,
    references,
    subject,
  });
});

app.get("/v0/inboxes/:inbox_id/threads", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const result = await mailbox(env, inbox.inbox_id).listThreads({
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
    ascending: c.req.query("ascending") === "true",
  });
  return jsonResponse(result);
});

app.get("/v0/inboxes/:inbox_id/threads/:thread_id", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const thread = await mailbox(env, inbox.inbox_id).getThread(pathValue(c.req.param("thread_id")), {
    limit: Number(c.req.query("limit") ?? 100) || 100,
    pageToken: c.req.query("page_token"),
  });
  if (!thread) return apiError(404, "thread_not_found", "The thread does not exist.");
  return jsonResponse(thread);
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const message = await mailbox(env, inbox.inbox_id).getMessage(messageId);
  if (!message) return apiError(404, "message_not_found", "The message does not exist.");
  return jsonResponse(message);
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id/raw", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const raw = await mailbox(env, inbox.inbox_id).getRawMessage(messageId) as { message_id: string; size: number } | null;
  if (!raw) return apiError(404, "raw_message_not_found", "The raw message does not exist.");
  return jsonResponse({ message_id: messageId, size: raw.size, ...(await signedDownload(env, "raw", inbox.inbox_id, messageId)) });
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id/attachments/:attachment_id", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  const attachmentId = pathValue(c.req.param("attachment_id"));
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const attachment = await mailbox(env, inbox.inbox_id).getAttachment(messageId, attachmentId) as Record<string, unknown> | null;
  if (!attachment) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  delete attachment.r2_key;
  return jsonResponse({ ...attachment, message_id: messageId, ...(await signedDownload(env, "attachment", inbox.inbox_id, messageId, attachmentId)) });
});

app.get("/v0/downloads/raw/:inbox_id/:message_id", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  if (!await validateSignedDownload(env, c, "raw", inboxId, messageId)) return apiError(403, "invalid_download_signature", "The download URL is invalid or expired.");
  const raw = await mailbox(env, inboxId).getRawMessage(messageId) as { raw_key: string } | null;
  const object = raw ? await env.EMAIL_BUCKET.get(raw.raw_key) : null;
  if (!object) return apiError(404, "raw_message_not_found", "The raw message does not exist.");
  return new Response(object.body, { headers: { "content-type": "message/rfc822", "content-length": String(object.size) } });
});

app.get("/v0/downloads/attachment/:inbox_id/:message_id/:attachment_id", async (c) => {
  const env = c.env as Env;
  const inboxId = pathValue(c.req.param("inbox_id"));
  const messageId = pathValue(c.req.param("message_id"));
  const attachmentId = pathValue(c.req.param("attachment_id"));
  if (!await validateSignedDownload(env, c, "attachment", inboxId, messageId, attachmentId)) return apiError(403, "invalid_download_signature", "The download URL is invalid or expired.");
  const attachment = await mailbox(env, inboxId).getAttachment(messageId, attachmentId) as Record<string, unknown> | null;
  if (!attachment) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  const object = await env.EMAIL_BUCKET.get(String(attachment.r2_key));
  if (!object) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  return new Response(object.body, {
    headers: {
      "content-type": String(attachment.content_type ?? "application/octet-stream"),
      "content-length": String(object.size),
      ...(attachment.filename ? { "content-disposition": `${String(attachment.content_disposition ?? "attachment")}; filename="${String(attachment.filename).replaceAll('"', '')}"` } : {}),
    },
  });
});

app.post("/v0/webhooks", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  let input: Record<string, unknown>;
  try { input = await c.req.json() as Record<string, unknown>; } catch { return apiError(400, "invalid_json", "Request body must be valid JSON."); }
  const url = typeof input.url === "string" ? input.url : "";
  const eventTypes = Array.isArray(input.event_types) ? input.event_types.filter((item): item is string => typeof item === "string") : [];
  try { new URL(url); } catch { return apiError(400, "invalid_url", "url must be a valid URL."); }
  if (!eventTypes.length) return apiError(400, "missing_event_types", "event_types must contain at least one event type.");
  const clientId = typeof input.client_id === "string" ? input.client_id : undefined;
  if (clientId) {
    const existing = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND client_id = ?").bind(organizationId, clientId).first<Record<string, unknown>>();
    if (existing) return jsonResponse(serializeWebhook(existing, true));
  }
  const now = nowIso();
  const row = {
    webhook_id: `wh_${randomToken(16)}`,
    organization_id: organizationId,
    url,
    secret: `whsec_${randomToken(24)}`,
    event_types_json: JSON.stringify(eventTypes),
    inbox_ids_json: Array.isArray(input.inbox_ids) ? JSON.stringify(input.inbox_ids.filter((item): item is string => typeof item === "string")) : null,
    custom_headers_json: input.custom_headers && typeof input.custom_headers === "object" ? JSON.stringify(input.custom_headers) : null,
    enabled: input.enabled === false ? 0 : 1,
    client_id: clientId ?? null,
    metadata_json: input.metadata && typeof input.metadata === "object" ? JSON.stringify(input.metadata) : null,
    created_at: now,
    updated_at: now,
  };
  await controlPlaneDb(env).prepare(`INSERT INTO webhooks (webhook_id, organization_id, url, secret, event_types_json, inbox_ids_json, custom_headers_json, enabled, client_id, metadata_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(row.webhook_id, row.organization_id, row.url, row.secret, row.event_types_json, row.inbox_ids_json, row.custom_headers_json, row.enabled, row.client_id, row.metadata_json, row.created_at, row.updated_at).run();
  return jsonResponse(serializeWebhook(row as unknown as Record<string, unknown>, true), 201);
});

app.get("/v0/webhooks", async (c) => {
  const env = c.env as Env;
  const result = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? ORDER BY created_at DESC").bind(c.get("organizationId")).all<Record<string, unknown>>();
  const rows = result.results ?? [];
  return jsonResponse({ count: rows.length, webhooks: rows.map((row) => serializeWebhook(row)) });
});

app.get("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  const row = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(c.get("organizationId"), c.req.param("webhook_id")).first<Record<string, unknown>>();
  if (!row) return apiError(404, "webhook_not_found", "The webhook does not exist.");
  return jsonResponse(serializeWebhook(row));
});

app.patch("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  const existing = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(organizationId, c.req.param("webhook_id")).first<Record<string, unknown>>();
  if (!existing) return apiError(404, "webhook_not_found", "The webhook does not exist.");
  const input = await c.req.json() as Record<string, unknown>;
  const next = { ...existing };
  if (typeof input.url === "string") next.url = input.url;
  if (Array.isArray(input.event_types)) next.event_types_json = JSON.stringify(input.event_types.filter((item): item is string => typeof item === "string"));
  if (Array.isArray(input.inbox_ids)) next.inbox_ids_json = JSON.stringify(input.inbox_ids.filter((item): item is string => typeof item === "string"));
  if (typeof input.enabled === "boolean") next.enabled = input.enabled ? 1 : 0;
  if (input.metadata && typeof input.metadata === "object") next.metadata_json = JSON.stringify(input.metadata);
  next.updated_at = nowIso();
  await controlPlaneDb(env).prepare("UPDATE webhooks SET url = ?, event_types_json = ?, inbox_ids_json = ?, enabled = ?, metadata_json = ?, updated_at = ? WHERE webhook_id = ?")
    .bind(next.url, next.event_types_json, next.inbox_ids_json, next.enabled, next.metadata_json, next.updated_at, next.webhook_id).run();
  return jsonResponse(serializeWebhook(next));
});

app.delete("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  await controlPlaneDb(env).prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ?").bind(c.req.param("webhook_id")).run();
  await controlPlaneDb(env).prepare("DELETE FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(c.get("organizationId"), c.req.param("webhook_id")).run();
  return jsonResponse({ success: true });
});

app.get("/v0/events", async (c) => {
  const env = c.env as Env;
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 100);
  const offset = Math.max(Number(c.req.query("page_token") ?? 0) || 0, 0);
  const result = await controlPlaneDb(env).prepare("SELECT * FROM events WHERE organization_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?").bind(c.get("organizationId"), limit + 1, offset).all<Record<string, unknown>>();
  const rows = (result.results ?? []).slice(0, limit);
  return jsonResponse({ count: rows.length, limit, ...((result.results?.length ?? 0) > limit ? { next_page_token: String(offset + limit) } : {}), events: rows.map((row) => JSON.parse(String(row.payload_json))) });
});

app.get("/v0/events/:event_id", async (c) => {
  const env = c.env as Env;
  const row = await controlPlaneDb(env).prepare("SELECT payload_json FROM events WHERE organization_id = ? AND event_id = ?").bind(c.get("organizationId"), c.req.param("event_id")).first<Record<string, unknown>>();
  if (!row) return apiError(404, "event_not_found", "The event does not exist.");
  return jsonResponse(JSON.parse(String(row.payload_json)));
});

app.all("/v0/*", (c) => {
  return apiError(501, "unsupported_agentmail_operation", "This AgentMail operation is not implemented by OpenAgentMail.", "Use one of the documented supported endpoints.");
});

async function nestedApiCall(env: Env, ctx: ExecutionContext, authorization: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: unknown }> {
  const headers = new Headers({ authorization });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await app.fetch(new Request(`http://openagentmail.internal${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }), env, ctx);
  const body = await response.json().catch(() => ({ error: "non_json_response" }));
  return { status: response.status, body };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === "/mcp") {
      return handleMcpRequest(request, env, (path, init) => nestedApiCall(env, ctx, request.headers.get("authorization") ?? "", path, init));
    }
    return app.fetch(request, env, ctx);
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    const inboxId = normalizeEmail(message.to);
    const inbox = await findInbox(env, inboxId);
    if (!inbox || inbox.status === "deactivated") {
      if (env.FALLBACK_FORWARD_ADDRESS && message.canBeForwarded) {
        try {
          await message.forward(env.FALLBACK_FORWARD_ADDRESS);
          console.log(JSON.stringify({ event: "email_routing_fallback_forwarded", inbox_id: inboxId }));
          return;
        } catch (error) {
          console.error("fallback forwarding failed", error);
        }
      }
      message.setReject("No such inbox");
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    const digest = await sha256HexBytes(raw);
    const rawKey = `raw/inbound/${digest}.eml`;
    await env.EMAIL_BUCKET.put(rawKey, raw, {
      httpMetadata: { contentType: "message/rfc822" },
    });
    await mailbox(env, inbox.inbox_id).ingestInbound({
      inboxId: inbox.inbox_id,
      envelopeFrom: message.from,
      envelopeTo: message.to,
      rawKey,
      rawSize: message.rawSize,
    });
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (batch.queue.includes("webhook")) {
          const body = message.body as { delivery_id?: string };
          if (body.delivery_id) await deliverWebhook(env, body.delivery_id);
        } else if (batch.queue.includes("outbound")) {
          const body = message.body as Record<string, unknown>;
          const payload = body.payload && typeof body.payload === "object" ? body.payload as Record<string, unknown> : body;
          const metadata = body.metadata && typeof body.metadata === "object" ? body.metadata as Record<string, unknown> : {};
          const type = String(body.type ?? body.event_type ?? "message.delivered");
          const providerId = String(payload.messageId ?? payload.message_id ?? "");
          if (providerId) {
            const normalizedId = normalizeProviderMessageId(providerId, env.DEPLOYMENT_DOMAIN);
            const index = await controlPlaneDb(env).prepare("SELECT inbox_id FROM outbound_index WHERE provider_message_id = ? OR provider_message_id = ?").bind(providerId, normalizedId).first<{ inbox_id: string }>();
            if (index) {
              const eventType = type.includes("bounce") || type.includes("failed") ? "message.bounced" : type.includes("complaint") ? "message.complained" : type.includes("reject") ? "message.rejected" : "message.delivered";
              if (!type.includes("deferred")) {
                await mailbox(env, index.inbox_id).recordDelivery({
                  messageId: normalizedId,
                  eventType,
                  timestamp: typeof metadata.eventTimestamp === "string" ? metadata.eventTimestamp : nowIso(),
                  recipient: typeof payload.recipient === "string" ? payload.recipient : undefined,
                });
              }
            }
          }
        } else if (batch.queue.includes("event")) {
          await insertEventAndDeliveries(env, message.body as Record<string, unknown>);
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env>;
