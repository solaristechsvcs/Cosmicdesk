import test from "node:test";
import assert from "node:assert/strict";
import {
  webhookUrl,
  notificationPayload,
  sendDiscord,
  createDiscordWorker,
} from "../src/discord.js";
const hook = "https://discord.com/api/webhooks/123456789/fake-test-token";
test("Discord destinations are restricted to webhook endpoints and redirects are refused", async () => {
  assert.equal(webhookUrl(hook), hook);
  assert.equal(webhookUrl(hook.replace("discord.com", "discordapp.com")), hook);
  for (const url of [
    "http://discord.com/api/webhooks/1/token",
    "https://example.com/api/webhooks/1/token",
    "https://discord.com.evil.test/api/webhooks/1/token",
    "https://discord.com/api/users/@me",
    "https://user:pass@discord.com/api/webhooks/1/token",
    hook + "?redirect=https://example.com",
    hook + "#fragment",
    hook + "?thread_id=42&thread_id=43",
  ])
    assert.throws(() => webhookUrl(url));
  let request;
  await sendDiscord(
    hook + "?thread_id=42",
    { content: "test" },
    {
      fetchImpl: async (url, options) => {
        request = { url, options };
        return new Response(null, { status: 204 });
      },
    },
  );
  assert.equal(new URL(request.url).searchParams.get("wait"), "true");
  assert.equal(new URL(request.url).searchParams.get("thread_id"), "42");
  assert.equal(request.options.redirect, "error");
  assert.ok(request.options.signal);
});
test("new-ticket payload contains staff link and metadata without private customer data or mentions", () => {
  const payload = notificationPayload(
    {
      id: 42,
      subject: "Need help @everyone",
      department: "Technical",
      priority: "high",
      guest_token: "secret",
      guest_email: "private@example.com",
      body: "private message",
    },
    "https://desk.example.com/",
  );
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.equal(payload.embeds[0].url, "https://desk.example.com/tickets/42");
  assert.equal(payload.embeds[0].title, "New ticket #42");
  const json = JSON.stringify(payload);
  assert.ok(!json.includes("private@example.com"));
  assert.ok(!json.includes("secret"));
  assert.ok(!json.includes("private message"));
  assert.ok(
    !notificationPayload({ id: 1, subject: "test" }, "javascript:alert(1)")
      .embeds[0].url,
  );
});
test("Discord errors redact secrets and provide bounded retry/rate-limit handling", async () => {
  await assert.rejects(
    sendDiscord(
      hook,
      {},
      {
        fetchImpl: async () => {
          throw Error(hook);
        },
      },
    ),
    (error) =>
      !error.message.includes("fake-test-token") && error.retryAfter === 30,
  );
  await assert.rejects(
    sendDiscord(
      hook,
      {},
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ retry_after: 120.2 }), { status: 429 }),
      },
    ),
    (error) => error.retryAfter === 121 && !error.permanent,
  );
  await assert.rejects(
    sendDiscord(
      hook,
      {},
      {
        fetchImpl: async () =>
          new Response("private Discord error body", { status: 401 }),
      },
    ),
    (error) =>
      error.permanent && error.message === "Discord returned HTTP 401.",
  );
});
test("disabled notification worker never claims jobs or calls Discord", async () => {
  let calls = 0;
  const worker = createDiscordWorker({
    pool: {
      execute: async () => [
        [
          { setting_key: "discord_enabled", setting_value: "0" },
          { setting_key: "discord_webhook_url", setting_value: hook },
        ],
      ],
      getConnection: () => {
        throw Error("must not claim");
      },
    },
    fetchImpl: async () => {
      calls++;
    },
    log: () => {},
  });
  await worker.tick();
  await worker.stop();
  assert.equal(calls, 0);
});
test("update notifications use event snapshots and show specific changes", () => {
  const data = {
    ticket: {
      id: 42,
      subject: "Ticket subject",
      department: "Technical",
      priority: "high",
      status: "pending",
    },
    actor: "Agent",
    changes: [{ name: "Status", from: "open", to: "pending" }],
    occurredAt: "2026-12-13T12:00:00.000Z",
    body: "private reply",
  };
  const payload = notificationPayload(
    {
      id: 42,
      subject: "changed later",
      department: "Billing",
      priority: "low",
      status: "closed",
    },
    "https://desk.example.com",
    { event: "status", data },
  );
  assert.equal(payload.embeds[0].title, "Status changed on ticket #42");
  assert.equal(payload.embeds[0].description, "Ticket subject");
  assert.equal(
    payload.embeds[0].fields.find((f) => f.name === "Status").value,
    "pending",
  );
  assert.equal(
    payload.embeds[0].fields.find((f) => f.name === "Status change").value,
    "open → pending",
  );
  assert.equal(payload.embeds[0].timestamp, data.occurredAt);
  assert.ok(!JSON.stringify(payload).includes("private reply"));
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  const reply = notificationPayload(data.ticket, "https://desk.example.com", {
    event: "reply",
    data: { ...data, actor: "Guest", changes: [] },
  });
  assert.equal(reply.embeds[0].title, "New reply on ticket #42");
  assert.equal(
    reply.embeds[0].fields.find((f) => f.name === "Reply from").value,
    "Guest",
  );
});
