import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import request from "supertest";
import { migrate } from "../src/migrations.js";
import { createApp } from "../src/app.js";
import { createDiscordWorker } from "../src/discord.js";

test(
  "Discord administration, atomic queueing, retries and restart delivery with MySQL",
  { skip: process.env.TEST_MYSQL !== "1" },
  async (t) => {
    const database = "cosmicdesk_discord_" + process.pid;
    assert.match(database, /^cosmicdesk_discord_\d+$/);
    const db = await mysql.createConnection({
      host: "127.0.0.1",
      user: "root",
      password: "testroot",
      multipleStatements: true,
    });
    let pool;
    const hook = "https://discord.com/api/webhooks/123456789/fake-test-token";
    try {
      await db.query("CREATE DATABASE `" + database + "`");
      await db.query("USE `" + database + "`");
      await db.query(
        await readFile(new URL("../schema.sql", import.meta.url), "utf8"),
      );
      await migrate(db, { log: () => {} });
      pool = mysql.createPool({
        host: "127.0.0.1",
        user: "root",
        password: "testroot",
        database,
      });
      const q = async (sql, args = []) => (await pool.execute(sql, args))[0];
      const password = await bcrypt.hash("long-test-password", 4);
      for (const [id, role] of [
        [1, "admin"],
        [2, "staff"],
        [3, "customer"],
      ])
        await q(
          "INSERT INTO users(id,name,email,password_hash,role) VALUES (?,?,?,?,?)",
          [id, role, role + "@example.com", password, role],
        );
      const config = {
        sessionSecret: "test-discord-secret-at-least-thirty-two-characters",
        secureCookies: false,
        publicUrl: "https://desk.example.com",
      };
      const app = createApp({ pool, config }),
        admin = request.agent(app),
        staff = request.agent(app),
        customer = request.agent(app),
        guest = request.agent(app);
      const post = async (agent, path, body) => {
        const page = await agent.get("/login").expect(200);
        const _csrf = page.text.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
        return agent
          .post(path)
          .type("form")
          .send({ _csrf, ...body });
      };
      for (const [agent, name] of [
        [admin, "admin"],
        [staff, "staff"],
        [customer, "customer"],
      ])
        assert.equal(
          (
            await post(agent, "/login", {
              email: name + "@example.com",
              password: "long-test-password",
            })
          ).status,
          302,
        );
      for (const agent of [guest, staff, customer]) {
        await agent.get("/admin/notifications").expect(403);
        assert.equal(
          (
            await post(agent, "/admin/notifications", {
              enabled: "1",
              webhook_url: hook,
            })
          ).status,
          403,
        );
      }
      await admin
        .post("/admin/notifications")
        .type("form")
        .send({ enabled: "1", webhook_url: hook })
        .expect(403);
      const ticket = {
        subject: "Discord test ticket",
        message: "private customer message",
        priority: "high",
        help_topic_id: "1",
      };
      assert.equal((await post(customer, "/tickets/new", ticket)).status, 302);
      const [[before]] = await db.query(
        "SELECT COUNT(*) count FROM discord_notifications",
      );
      assert.equal(before.count, 0);
      assert.equal(
        (await post(admin, "/admin/notifications", { enabled: "1" })).status,
        400,
      );
      assert.equal(
        (
          await post(admin, "/admin/notifications", {
            enabled: "1",
            webhook_url: "https://example.com/steal",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await post(admin, "/admin/notifications", {
            enabled: "1",
            webhook_url: hook,
            public_url: "https://notifications.example.com",
          })
        ).status,
        302,
      );
      const settingsPage = await admin.get("/admin/notifications").expect(200);
      assert.ok(!settingsPage.text.includes("fake-test-token"));
      assert.ok(settingsPage.text.includes("Saved (hidden)"));
      let tests = 0;
      t.mock.method(globalThis, "fetch", async () => {
        tests++;
        return new Response(null, { status: 204 });
      });
      assert.equal(
        (await post(admin, "/admin/notifications/test", {})).status,
        302,
      );
      assert.equal(tests, 1);
      assert.equal(
        (
          await post(admin, "/admin/notifications", {
            enabled: "1",
            webhook_url: "",
          })
        ).status,
        302,
      );
      assert.equal((await post(customer, "/tickets/new", ticket)).status, 302);
      const guestCreated = await post(guest, "/tickets/new", {
        ...ticket,
        name: "Guest",
        email: "guest@example.com",
      });
      assert.equal(guestCreated.status, 200);
      assert.equal(
        (await post(customer, "/tickets/new", { ...ticket, subject: "" }))
          .status,
        400,
      );
      const [[queued]] = await db.query(
        "SELECT COUNT(*) count FROM discord_notifications",
      );
      assert.equal(queued.count, 2);
      const sent = [];
      const makeWorker = (fetchImpl) =>
        createDiscordWorker({ pool, config, fetchImpl, log: () => {} });
      const worker = makeWorker(async (url, options) => {
        sent.push(JSON.parse(options.body));
        return new Response(null, { status: 204 });
      });
      await worker.tick();
      await worker.stop();
      assert.equal(sent.length, 2);
      assert.ok(
        sent.every((payload) =>
          payload.embeds[0].url.startsWith(
            "https://notifications.example.com/tickets/",
          ),
        ),
      );
      assert.ok(
        sent.every(
          (payload) =>
            !JSON.stringify(payload).includes("private customer message") &&
            !JSON.stringify(payload).includes("guest@example.com") &&
            !JSON.stringify(payload).includes("?token="),
        ),
      );
      const [[delivered]] = await db.query(
        "SELECT COUNT(*) count FROM discord_notifications WHERE delivered_at IS NOT NULL",
      );
      assert.equal(delivered.count, 2);
      await db.query(
        "UPDATE discord_notifications SET delivered_at=NULL,attempts=0,next_attempt_at=NOW() ORDER BY id LIMIT 1",
      );
      const offline = makeWorker(async () => {
        throw Error(hook);
      });
      await offline.tick();
      await offline.stop();
      const [[pending]] = await db.query(
        "SELECT * FROM discord_notifications WHERE delivered_at IS NULL",
      );
      assert.equal(pending.attempts, 1);
      assert.equal(pending.failed, 0);
      assert.ok(!pending.last_error.includes("fake-test-token"));
      const [[tickets]] = await db.query("SELECT COUNT(*) count FROM tickets");
      assert.equal(tickets.count, 3);
      await q(
        "UPDATE discord_notifications SET next_attempt_at=NOW() WHERE id=?",
        [pending.id],
      );
      const limited = makeWorker(
        async () =>
          new Response(JSON.stringify({ retry_after: 120 }), { status: 429 }),
      );
      await limited.tick();
      await limited.stop();
      const [[backoff]] = await db.query(
        "SELECT TIMESTAMPDIFF(SECOND,NOW(),next_attempt_at) delay FROM discord_notifications WHERE id=?",
        [pending.id],
      );
      assert.ok(backoff.delay >= 115);
      await q(
        "UPDATE discord_notifications SET next_attempt_at=NOW() WHERE id=?",
        [pending.id],
      );
      const invalid = makeWorker(
        async () => new Response(null, { status: 401 }),
      );
      await invalid.tick();
      await invalid.stop();
      const [[failed]] = await db.query(
        "SELECT failed FROM discord_notifications WHERE id=?",
        [pending.id],
      );
      assert.equal(failed.failed, 1);
      assert.equal(
        (await post(admin, "/admin/notifications/retry", {})).status,
        302,
      );
      assert.equal((await post(admin, "/admin/notifications", {})).status, 302);
      const paused = makeWorker(async () => {
        throw Error("must not send while disabled");
      });
      await paused.tick();
      await paused.stop();
      const [[notRetried]] = await db.query(
        "SELECT attempts FROM discord_notifications WHERE id=?",
        [pending.id],
      );
      assert.equal(notRetried.attempts, 0);
      assert.equal(
        (await post(admin, "/admin/notifications", { enabled: "1" })).status,
        302,
      );
      const restarted = makeWorker(
        async () => new Response(null, { status: 204 }),
      );
      await restarted.tick();
      await restarted.stop();
      const [[resumed]] = await db.query(
        "SELECT delivered_at FROM discord_notifications WHERE id=?",
        [pending.id],
      );
      assert.ok(resumed.delivered_at);
      assert.equal(
        (
          await post(admin, "/admin/notifications", {
            enabled: "1",
            clear_webhook: "1",
          })
        ).status,
        302,
      );
      const [[cleared]] = await db.query(
        "SELECT setting_value FROM settings WHERE setting_key='discord_webhook_url'",
      );
      assert.equal(cleared.setting_value, "");
    } finally {
      if (pool) await pool.end();
      await db.query("DROP DATABASE IF EXISTS `" + database + "`");
      await db.end();
    }
  },
);
