import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: "Bearer test-root-key" };

describe("/v0/inboxes", () => {
  it("rejects unauthenticated requests", async () => {
    const response = await SELF.fetch("http://localhost/v0/inboxes");
    expect(response.status).toBe(401);
  });

  it("creates, gets, and lists an AgentMail-shaped inbox", async () => {
    const create = await SELF.fetch("http://localhost/v0/inboxes", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ username: "agent-one", display_name: "Agent One", client_id: "client-one" }),
    });

    expect(create.status).toBe(200);
    const inbox = await create.json() as Record<string, unknown>;
    expect(inbox.inbox_id).toBe("agent-one@mail.example.com");
    expect(inbox.email).toBe("agent-one@mail.example.com");
    expect(inbox.display_name).toBe("Agent One");
    expect(inbox.client_id).toBe("client-one");
    expect(inbox.pod_id).toBe("00000000-0000-4000-8000-000000000000");

    const duplicate = await SELF.fetch("http://localhost/v0/inboxes", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ username: "different", client_id: "client-one" }),
    });
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json() as Record<string, unknown>).inbox_id).toBe(inbox.inbox_id);

    const get = await SELF.fetch(`http://localhost/v0/inboxes/${inbox.inbox_id}`, { headers: auth });
    expect(get.status).toBe(200);
    expect((await get.json() as Record<string, unknown>).inbox_id).toBe(inbox.inbox_id);

    const list = await SELF.fetch("http://localhost/v0/inboxes", { headers: auth });
    expect(list.status).toBe(200);
    const body = await list.json() as { count: number; inboxes: Array<Record<string, unknown>> };
    expect(body.inboxes.some((item) => item.inbox_id === inbox.inbox_id)).toBe(true);
  });
});
