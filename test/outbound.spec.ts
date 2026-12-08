import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: "Bearer test-root-key" };

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  return (await response.json() as { inbox_id: string }).inbox_id;
}

describe("outbound messages", () => {
  it("sends a message, stores it, threads a reply, and exposes raw downloads", async () => {
    const inboxId = await createInbox("sender-one");

    const send = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/send`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        to: "person@example.org",
        subject: "Outbound hello",
        text: "Hello from the agent.",
      }),
    });
    expect(send.status).toBe(200);
    const sent = await send.json() as { message_id: string; thread_id: string };
    expect(sent.message_id).toMatch(/^<.+@mail\.example\.com>$/);

    const stored = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent(sent.message_id)}`, { headers: auth });
    expect(stored.status).toBe(200);
    expect(await stored.json() as Record<string, unknown>).toMatchObject({
      message_id: sent.message_id,
      subject: "Outbound hello",
      text: "Hello from the agent.",
      labels: ["sent"],
    });

    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent(sent.message_id)}/reply`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "Following up." }),
    });
    expect(reply.status).toBe(200);
    const replied = await reply.json() as { message_id: string; thread_id: string };
    expect(replied.thread_id).toBe(sent.thread_id);

    const thread = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/threads/${sent.thread_id}`, { headers: auth });
    expect(thread.status).toBe(200);
    const threadBody = await thread.json() as { message_count: number; messages: Array<Record<string, unknown>> };
    expect(threadBody.message_count).toBe(2);
    expect(threadBody.messages.map((message) => message.message_id)).toEqual([sent.message_id, replied.message_id]);

    const raw = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent(sent.message_id)}/raw`, { headers: auth });
    expect(raw.status).toBe(200);
    const rawBody = await raw.json() as { size: number; download_url: string };
    expect(rawBody.size).toBeGreaterThan(100);
    const download = await SELF.fetch(rawBody.download_url);
    expect(download.status).toBe(200);
    expect(await download.text()).toContain("Subject: Outbound hello");
  });
});
