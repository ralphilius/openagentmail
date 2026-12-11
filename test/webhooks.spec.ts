import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { controlPlaneDb } from "../src/control-plane-client";

const auth = { authorization: "Bearer test-root-key" };

describe("webhooks and events", () => {
  it("creates webhook endpoints and turns queued events into delivery rows", async () => {
    const create = await worker.fetch(new Request("http://localhost/v0/webhooks", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/hook", event_types: ["message.received"], client_id: "hook-one" }),
    }), env, createExecutionContext());
    expect(create.status).toBe(201);
    const webhook = await create.json() as { webhook_id: string; secret: string; event_types: string[] };
    expect(webhook.webhook_id).toMatch(/^wh_/);
    expect(webhook.secret).toMatch(/^whsec_/);

    const event = {
      type: "event",
      event_type: "message.received",
      event_id: crypto.randomUUID(),
      message: { inbox_id: "agent-one@mail.example.com", message_id: "<queued@example.org>", thread_id: crypto.randomUUID() },
    };
    let acked = false;
    const batch = {
      queue: "openagentmail-events",
      messages: [{
        id: "message-1",
        timestamp: new Date(),
        body: event,
        attempts: 1,
        ack: () => { acked = true; },
        retry: () => { throw new Error("unexpected retry"); },
      }],
    };
    await worker.queue(batch as unknown as MessageBatch<unknown>, env);
    expect(acked).toBe(true);

    const stored = await controlPlaneDb(env).prepare("SELECT event_id, event_type FROM events WHERE event_id = ?").bind(event.event_id).first<Record<string, unknown>>();
    expect(stored?.event_type).toBe("message.received");
    const delivery = await controlPlaneDb(env).prepare("SELECT webhook_id, event_id, status FROM webhook_deliveries WHERE event_id = ?").bind(event.event_id).first<Record<string, unknown>>();
    expect(delivery).toMatchObject({ webhook_id: webhook.webhook_id, event_id: event.event_id, status: "pending" });

    const list = await worker.fetch(new Request("http://localhost/v0/events", { headers: auth }), env, createExecutionContext());
    expect(list.status).toBe(200);
    const events = await list.json() as { events: Array<{ event_id: string }> };
    expect(events.events.some((item) => item.event_id === event.event_id)).toBe(true);
  });
});
