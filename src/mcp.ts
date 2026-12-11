import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authenticate } from "./control-plane";
import { apiError } from "./utils";

export type McpApiCaller = (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>;

function structuredToolResult(status: number, payload: unknown) {
  const structuredContent = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : { result: payload };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent,
    ...(status >= 400 ? { isError: true } : {}),
  };
}

async function callApiTool(callApi: McpApiCaller, path: string, init?: { method?: string; body?: unknown }) {
  const response = await callApi(path, init);
  return structuredToolResult(response.status, response.body);
}

function inboxPath(inboxId: string): string {
  return `/v0/inboxes/${encodeURIComponent(inboxId)}`;
}

function createServer(callApi: McpApiCaller): McpServer {
  const server = new McpServer({ name: "openagentmail", version: "0.1.0" });

  server.registerTool("list_inboxes", {
    description: "List OpenAgentMail inboxes.",
    inputSchema: z.object({}),
  }, async () => callApiTool(callApi, "/v0/inboxes"));

  server.registerTool("create_inbox", {
    description: "Create an OpenAgentMail inbox.",
    inputSchema: z.object({
      username: z.string().min(1).optional(),
      display_name: z.string().optional(),
      client_id: z.string().optional(),
    }),
  }, async (input) => callApiTool(callApi, "/v0/inboxes", { method: "POST", body: input }));

  server.registerTool("list_messages", {
    description: "List messages in an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages${limit ? `?limit=${limit}` : ""}`));

  server.registerTool("get_message", {
    description: "Get a message from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      message_id: z.string().min(1),
    }),
  }, async ({ inbox_id, message_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/${encodeURIComponent(message_id)}`));

  server.registerTool("send_message", {
    description: "Send an email message from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      to: z.array(z.string()).min(1),
      subject: z.string().optional(),
      text: z.string().optional(),
      html: z.string().optional(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
    }),
  }, async ({ inbox_id, ...body }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/send`, { method: "POST", body }));

  server.registerTool("reply_message", {
    description: "Reply to an email message.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      message_id: z.string().min(1),
      text: z.string().optional(),
      html: z.string().optional(),
      reply_all: z.boolean().optional(),
    }),
  }, async ({ inbox_id, message_id, ...body }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/${encodeURIComponent(message_id)}/reply`, { method: "POST", body }));

  server.registerTool("list_threads", {
    description: "List threads in an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit }) => callApiTool(callApi, `${inboxPath(inbox_id)}/threads${limit ? `?limit=${limit}` : ""}`));

  server.registerTool("get_thread", {
    description: "Get a thread from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      thread_id: z.string().min(1),
    }),
  }, async ({ inbox_id, thread_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/threads/${encodeURIComponent(thread_id)}`));

  server.registerTool("list_events", {
    description: "List OpenAgentMail events.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ limit }) => callApiTool(callApi, `/v0/events${limit ? `?limit=${limit}` : ""}`));

  return server;
}

export async function handleMcpRequest(request: Request, env: Env, callApi: McpApiCaller): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth) return apiError(401, "unauthenticated", "A valid bearer API key is required.", "Set Authorization: Bearer <api key>.");
  const handler = createMcpHandler(() => createServer(callApi), {
    legacy: "stateless",
    onerror: (error) => console.error("mcp_request_failed", error),
  });
  return handler.fetch(request);
}
