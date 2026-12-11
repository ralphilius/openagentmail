import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: "Bearer test-root-key" };

function mcpBody(method: string, id?: number, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) });
}

async function postMcp(body: string, headers: Record<string, string> = auth): Promise<Response> {
  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body,
  });
}


async function readMcpJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text.startsWith("event:")) return JSON.parse(text) as Record<string, unknown>;
  const data = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
  return JSON.parse(data) as Record<string, unknown>;
}


async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await postMcp(mcpBody("tools/call", id, { name, arguments: args }));
  expect(response.status).toBe(200);
  return readMcpJson(response);
}

describe("MCP endpoint", () => {
  it("requires authentication and exposes inbox tools", async () => {
    const initialize = mcpBody("initialize", 1, {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });

    const unauthenticated = await postMcp(initialize, {});
    expect(unauthenticated.status).toBe(401);

    const initialized = await postMcp(initialize);
    expect(initialized.status).toBe(200);
    const initializeResult = await readMcpJson(initialized) as { result?: { serverInfo?: { name?: string } } };
    expect(initializeResult.result?.serverInfo?.name).toBe("openagentmail");

    const ready = await postMcp(mcpBody("notifications/initialized"));
    expect([200, 202]).toContain(ready.status);

    const toolsResponse = await postMcp(mcpBody("tools/list", 2));
    expect(toolsResponse.status).toBe(200);
    const toolsResult = await readMcpJson(toolsResponse) as { result?: { tools?: Array<{ name: string }> } };
    expect(toolsResult.result?.tools?.map((tool) => tool.name)).toContain("list_inboxes");

    const createResult = await callTool(3, "create_inbox", { username: "mcp-agent", display_name: "MCP Agent" }) as { result?: { structuredContent?: { inbox_id?: string } } };
    expect(createResult.result?.structuredContent?.inbox_id).toBe("mcp-agent@mail.example.com");

    const sendResult = await callTool(4, "send_message", {
      inbox_id: "mcp-agent@mail.example.com",
      to: ["person@example.org"],
      subject: "MCP smoke",
      text: "Sent through MCP.",
    }) as { result?: { structuredContent?: { message_id?: string } } };
    expect(sendResult.result?.structuredContent?.message_id).toMatch(/^<.+@mail.example.com>$/);

    const callResult = await callTool(5, "list_inboxes", {}) as { result?: { structuredContent?: { inboxes?: Array<{ inbox_id?: string }> } } };
    expect(callResult.result?.structuredContent?.inboxes?.some((inbox) => inbox.inbox_id === "mcp-agent@mail.example.com")).toBe(true);
  });
});
