import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app.js";
import { verifyInteraction } from "../src/discord-interactions.js";
import { sendBotNotification } from "../src/discord-application.js";
import { sendTicketNotification } from "../src/discord.js";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("hex");
const appId = "100000000000000001",
  guildId = "100000000000000002",
  channelId = "100000000000000003";
const config = {
  sessionSecret: "long-enough-test-session-secret-for-discord",
  secureCookies: false,
  discordApplication: {
    enabled: true,
    applicationId: appId,
    publicKey,
    botToken: "fake-unit-token",
    guildId,
    channelId,
  },
};
const signature = (body, timestamp) =>
  sign(
    null,
    Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]),
    keys.privateKey,
  ).toString("hex");
test("interaction verification authenticates raw bytes and rejects tampering/stale requests", () => {
  const timestamp = String(Math.floor(Date.now() / 1000)),
    raw = Buffer.from('{"type":1}'),
    signed = signature(raw, timestamp);
  assert.equal(verifyInteraction(raw, signed, timestamp, publicKey), true);
  assert.equal(
    verifyInteraction(Buffer.from('{ "type":1}'), signed, timestamp, publicKey),
    false,
  );
  assert.equal(
    verifyInteraction(raw, signed, timestamp, publicKey, Date.now() + 301000),
    false,
  );
  assert.equal(verifyInteraction(raw, "bad", timestamp, publicKey), false);
});
test("signed endpoint PING works without sessions/CSRF and invalid signatures cannot reach DB", async () => {
  const app = createApp({
    config,
    pool: {
      execute: () => {
        throw Error("PING must not query DB");
      },
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000)),
    raw = JSON.stringify({ type: 1, application_id: appId });
  const pong = await request(app)
    .post("/discord/interactions")
    .set("Content-Type", "application/json")
    .set("X-Signature-Timestamp", timestamp)
    .set("X-Signature-Ed25519", signature(raw, timestamp))
    .send(raw)
    .expect(200);
  assert.deepEqual(pong.body, { type: 1 });
  await request(app)
    .post("/discord/interactions")
    .set("Content-Type", "application/json")
    .set("X-Signature-Timestamp", timestamp)
    .set("X-Signature-Ed25519", "0".repeat(128))
    .send(raw)
    .expect(401);
  const old = String(Math.floor(Date.now() / 1000) - 301);
  await request(app)
    .post("/discord/interactions")
    .set("Content-Type", "application/json")
    .set("X-Signature-Timestamp", old)
    .set("X-Signature-Ed25519", signature(raw, old))
    .send(raw)
    .expect(401);
});
test("bot notifications verify application key and server/channel before adding interactive buttons", async () => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    sent.push({ url, options });
    if (url.endsWith("/oauth2/applications/@me"))
      return Response.json({ id: appId, verify_key: publicKey });
    if (options.method !== "POST")
      return Response.json({ id: channelId, guild_id: guildId });
    return Response.json({ id: "100000000000000099" });
  };
  await sendBotNotification(
    config,
    { embeds: [{ title: "Ticket" }], username: "CosmicDesk" },
    42,
    { fetchImpl },
  );
  const posted = sent.find((call) => call.options.method === "POST");
  const body = JSON.parse(posted.options.body);
  assert.equal(
    posted.url,
    "https://discord.com/api/v10/channels/" + channelId + "/messages",
  );
  assert.equal(body.components[0].components[0].custom_id, "cd:reply:42");
  assert.equal(body.components[0].components[0].label, "Reply to ticket");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.ok(!("username" in body));
  assert.equal(posted.options.redirect, "error");
  const badConfig = {
    ...config,
    discordApplication: {
      ...config.discordApplication,
      botToken: "fake-unit-wrong-token",
    },
  };
  let posts = 0;
  await assert.rejects(
    sendBotNotification(badConfig, { embeds: [] }, 42, {
      fetchImpl: async (url, options) => {
        if (options.method === "POST") posts++;
        return Response.json(
          url.endsWith("/oauth2/applications/@me")
            ? { id: appId, verify_key: "f".repeat(64) }
            : { id: channelId, guild_id: guildId },
        );
      },
    }),
    (error) => error.permanent === true,
  );
  assert.equal(posts, 0);
});
test("one-way webhook delivery remains available when application replies are disabled", async () => {
  let destination;
  await sendTicketNotification({
    config: {},
    webhook: "https://discord.com/api/webhooks/123456789/fake-test-token",
    payload: { content: "test" },
    ticketId: 42,
    fetchImpl: async (url) => {
      destination = url;
      return new Response(null, { status: 204 });
    },
  });
  assert.ok(destination.includes("/api/webhooks/123456789/"));
  assert.ok(destination.includes("wait=true"));
});
