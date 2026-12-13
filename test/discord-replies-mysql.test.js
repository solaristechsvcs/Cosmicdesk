import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import request from "supertest";
import { migrate } from "../src/migrations.js";
import { createApp } from "../src/app.js";
import { createDiscordWorker } from "../src/discord.js";

test(
  "Discord modal replies require linked current staff access and are atomic/idempotent",
  { skip: process.env.TEST_MYSQL !== "1" },
  async (t) => {
    const database = "cosmicdesk_replies_" + process.pid;
    assert.match(database, /^cosmicdesk_replies_\d+$/);
    const db = await mysql.createConnection({
      host: "127.0.0.1",
      user: "root",
      password: "testroot",
      multipleStatements: true,
    });
    let pool;
    const keys = generateKeyPairSync("ed25519"),
      publicKey = keys.publicKey
        .export({ format: "der", type: "spki" })
        .subarray(-32)
        .toString("hex");
    const applicationId = "400000000000000001",
      guildId = "400000000000000002",
      channelId = "400000000000000003",
      staffDiscord = "400000000000000004",
      otherDiscord = "400000000000000005",
      customerDiscord = "400000000000000006",
      adminDiscord = "400000000000000007";
    let nextId = 500000000000000000n;
    const id = () => String(++nextId),
      confirmations = [],
      botMessages = [];
    let failConfirmation = false;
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
      for (const [userId, role] of [
        [1, "admin"],
        [2, "staff"],
        [3, "customer"],
        [4, "staff"],
      ])
        await q(
          "INSERT INTO users(id,name,email,password_hash,role) VALUES (?,?,?,?,?)",
          [
            userId,
            role + " " + userId,
            role + userId + "@example.com",
            password,
            role,
          ],
        );
      await db.query(
        "INSERT INTO staff_departments(user_id,department_id) VALUES (2,1),(4,2); INSERT INTO tickets(id,subject,department_id,customer_id) VALUES (1,'Discord reply target',1,3),(2,'Other department ticket',2,3)",
      );
      const config = {
        sessionSecret: "private-test-session-secret-at-least-thirty-two",
        secureCookies: false,
        publicUrl: "https://desk.example.com",
        discordApplication: {
          enabled: true,
          applicationId,
          publicKey,
          botToken: "fake-replies-bot-token",
          guildId,
          channelId,
        },
      };
      t.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/oauth2/applications/@me"))
          return Response.json({ id: applicationId, verify_key: publicKey });
        if (url.endsWith("/channels/" + channelId))
          return Response.json({ id: channelId, guild_id: guildId });
        if (options.method === "PATCH") {
          if (failConfirmation) throw Error("never log interaction tokens");
          confirmations.push(JSON.parse(options.body));
          return Response.json({ id: id() });
        }
        if (options.method === "POST" && url.endsWith("/messages")) {
          botMessages.push(JSON.parse(options.body));
          return Response.json({ id: id() });
        }
        throw Error("Unexpected external request");
      });
      const app = createApp({ config, pool }),
        admin = request.agent(app),
        staff = request.agent(app),
        customer = request.agent(app);
      const post = async (agent, path, body) => {
        const page = await agent.get("/login").expect(200);
        const _csrf = page.text.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
        return agent
          .post(path)
          .type("form")
          .send({ _csrf, ...body });
      };
      for (const [agent, email] of [
        [admin, "admin1@example.com"],
        [staff, "staff2@example.com"],
        [customer, "customer3@example.com"],
      ])
        assert.equal(
          (
            await post(agent, "/login", {
              email,
              password: "long-test-password",
            })
          ).status,
          302,
        );
      for (const agent of [staff, customer]) {
        await agent.get("/admin/discord-staff").expect(403);
        assert.equal(
          (
            await post(agent, "/admin/discord-staff", {
              user_id: "2",
              discord_user_id: staffDiscord,
            })
          ).status,
          403,
        );
      }
      await admin
        .post("/admin/discord-staff")
        .type("form")
        .send({ user_id: "2", discord_user_id: staffDiscord })
        .expect(403);
      assert.equal(
        (
          await post(admin, "/admin/discord-staff", {
            user_id: "3",
            discord_user_id: customerDiscord,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await post(admin, "/admin/discord-staff", {
            user_id: "2",
            discord_user_id: "not-an-id",
          })
        ).status,
        400,
      );
      const link = async (userId, discordId) => {
        assert.equal(
          (
            await post(admin, "/admin/discord-staff", {
              user_id: String(userId),
              discord_user_id: discordId,
            })
          ).status,
          302,
        );
      };
      await link(2, staffDiscord);
      await link(4, otherDiscord);
      assert.equal(
        (
          await post(admin, "/admin/discord-staff", {
            user_id: "4",
            discord_user_id: staffDiscord,
          })
        ).status,
        400,
      );
      await q(
        "INSERT INTO discord_staff_links(guild_id,discord_user_id,user_id) VALUES (?,?,3)",
        [guildId, customerDiscord],
      );
      assert.equal(
        (
          await post(admin, "/admin/notifications", {
            enabled: "1",
            public_url: "https://desk.example.com",
          })
        ).status,
        302,
      );
      const settings = await admin.get("/admin/notifications").expect(200);
      assert.ok(!settings.text.includes("fake-replies-bot-token"));
      assert.equal(
        (await post(admin, "/admin/notifications/test", {})).status,
        302,
      );
      assert.equal(botMessages.length, 1);
      assert.ok(!botMessages[0].components);
      const signed = async (payload) => {
        const raw = JSON.stringify(payload),
          timestamp = String(Math.floor(Date.now() / 1000));
        const signature = sign(
          null,
          Buffer.concat([Buffer.from(timestamp), Buffer.from(raw)]),
          keys.privateKey,
        ).toString("hex");
        return request(app)
          .post("/discord/interactions")
          .set("Content-Type", "application/json")
          .set("X-Signature-Timestamp", timestamp)
          .set("X-Signature-Ed25519", signature)
          .send(raw)
          .expect(200);
      };
      const base = (type, userId = staffDiscord) => ({
        id: id(),
        application_id: applicationId,
        guild_id: guildId,
        channel_id: channelId,
        member: {
          user: { id: userId },
          roles: ["discord-admin-role-does-not-grant-access"],
        },
        token: "fake-interaction-token",
        type,
      });
      const click = async (ticketId = 1, userId = staffDiscord, extra = {}) =>
        (
          await signed({
            ...base(3, userId),
            data: { component_type: 2, custom_id: "cd:reply:" + ticketId },
            ...extra,
          })
        ).body;
      const submission = (modal, body, userId = staffDiscord) => ({
        ...base(5, userId),
        data: {
          custom_id: modal.data.custom_id,
          components: [
            {
              type: 18,
              component: { type: 4, custom_id: "reply_body", value: body },
            },
          ],
        },
      });
      const submit = async (payload) => {
        const response = await signed(payload);
        await app.locals.discordInteractions.drain();
        return response.body;
      };
      const count = async () => {
        const [[row]] = await db.query(
          "SELECT COUNT(*) count FROM ticket_messages",
        );
        return row.count;
      };
      assert.equal((await click(1, "400000000000000099")).type, 4);
      assert.equal((await click(1, customerDiscord)).type, 4);
      assert.equal((await click(2, staffDiscord)).type, 4);
      assert.equal(
        (await click(1, staffDiscord, { guild_id: "400000000000000099" })).type,
        4,
      );
      assert.equal(
        (await click(1, staffDiscord, { channel_id: "400000000000000099" }))
          .type,
        4,
      );
      const first = await click();
      assert.equal(first.type, 9);
      assert.ok(first.data.title.includes("#1"));
      assert.match(first.data.custom_id, /^cd:modal:[a-f0-9]{64}$/);
      assert.ok(first.data.components[0].label.includes("Public"));
      const firstSubmission = submission(
        first,
        "<b>Public staff reply from Discord</b>",
      );
      const acknowledged = await submit(firstSubmission);
      assert.equal(acknowledged.type, 5);
      assert.equal(acknowledged.data.flags, 64);
      assert.equal(await count(), 1);
      const [[saved]] = await db.query("SELECT * FROM ticket_messages LIMIT 1");
      assert.equal(saved.author_id, 2);
      assert.equal(saved.author_name, "staff 2");
      assert.equal(saved.internal_note, 0);
      assert.equal(saved.body, "<b>Public staff reply from Discord</b>");
      assert.ok(
        confirmations.at(-1).content.includes("posted to ticket #1 as staff 2"),
      );
      const customerView = await customer.get("/tickets/1").expect(200);
      assert.ok(
        customerView.text.includes(
          "&lt;b&gt;Public staff reply from Discord&lt;/b&gt;",
        ),
      );
      await submit(firstSubmission);
      await submit({ ...firstSubmission, id: id() });
      assert.equal(await count(), 1);
      const beforeDenied = await count();
      const stolen = await click();
      await submit(submission(stolen, "must not post", otherDiscord));
      assert.equal(await count(), beforeDenied);
      const membership = await click();
      await db.query("DELETE FROM staff_departments WHERE user_id=2");
      await submit(submission(membership, "revoked membership reply"));
      assert.equal(await count(), beforeDenied);
      await db.query("INSERT INTO staff_departments VALUES (2,1)");
      const demoted = await click();
      await db.query("UPDATE users SET role='customer' WHERE id=2");
      await submit(submission(demoted, "demoted reply"));
      assert.equal(await count(), beforeDenied);
      await db.query("UPDATE users SET role='staff' WHERE id=2");
      const unlinked = await click();
      assert.equal(
        (
          await post(admin, "/admin/discord-staff/remove", {
            discord_user_id: staffDiscord,
          })
        ).status,
        302,
      );
      await submit(submission(unlinked, "unlinked reply"));
      assert.equal(await count(), beforeDenied);
      await link(2, staffDiscord);
      const moved = await click();
      assert.equal(
        (
          await post(admin, "/tickets/1/routing", {
            department_id: "2",
            priority: "high",
          })
        ).status,
        302,
      );
      await submit(submission(moved, "moved ticket reply"));
      assert.equal(await count(), beforeDenied);
      assert.equal(
        (
          await post(admin, "/tickets/1/routing", {
            department_id: "1",
            priority: "normal",
          })
        ).status,
        302,
      );
      const expired = await click();
      const nonceHash = createHash("sha256")
        .update(expired.data.custom_id.slice("cd:modal:".length))
        .digest("hex");
      await q(
        "UPDATE discord_reply_forms SET expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE nonce_hash=?",
        [nonceHash],
      );
      await submit(submission(expired, "expired reply"));
      assert.equal(await count(), beforeDenied);
      await submit(
        submission(
          { data: { custom_id: "cd:modal:" + "f".repeat(64) } },
          "forged form",
        ),
      );
      assert.equal(await count(), beforeDenied);
      const invalid = await click();
      assert.equal((await submit(submission(invalid, " "))).type, 4);
      assert.equal(
        (await submit(submission(invalid, "x".repeat(4001)))).type,
        4,
      );
      assert.equal(await count(), beforeDenied);
      // Concurrent delivery/replay of one signed submission still posts exactly one reply.
      const concurrent = await click();
      const concurrentPayload = submission(concurrent, "Concurrent reply");
      await Promise.all([signed(concurrentPayload), signed(concurrentPayload)]);
      await app.locals.discordInteractions.drain();
      assert.equal(await count(), beforeDenied + 1);
      const atomic = await click();
      const atomicPayload = submission(atomic, "Atomic reply");
      await db.query(
        "CREATE TRIGGER reject_discord_reply_event BEFORE INSERT ON discord_notifications FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='intentional reply queue failure'",
      );
      await submit(atomicPayload);
      assert.equal(await count(), beforeDenied + 1);
      await db.query("DROP TRIGGER reject_discord_reply_event");
      await submit(atomicPayload);
      assert.equal(await count(), beforeDenied + 2);
      failConfirmation = true;
      const missingConfirmation = await click();
      const missingPayload = submission(
        missingConfirmation,
        "Saved despite confirmation outage",
      );
      await submit(missingPayload);
      assert.equal(await count(), beforeDenied + 3);
      failConfirmation = false;
      await submit(missingPayload);
      assert.equal(await count(), beforeDenied + 3);
      await link(1, adminDiscord);
      const adminModal = await click(2, adminDiscord);
      assert.equal(adminModal.type, 9);
      await submit(
        submission(
          adminModal,
          "Admin can reply across departments",
          adminDiscord,
        ),
      );
      assert.equal(await count(), beforeDenied + 4);
      assert.equal(
        (await post(admin, "/tickets/1/status", { status: "closed" })).status,
        302,
      );
      const closed = await click();
      assert.equal(closed.type, 9);
      await submit(submission(closed, "Staff reply on a closed ticket"));
      const [[closedTicket]] = await db.query(
        "SELECT status FROM tickets WHERE id=1",
      );
      assert.equal(closedTicket.status, "closed");
      const [events] = await db.query(
        "SELECT event_data FROM discord_notifications WHERE event_type='reply'",
      );
      assert.ok(events.length >= 5);
      assert.ok(
        !JSON.stringify(events).includes("Public staff reply from Discord"),
      );
      assert.ok(!JSON.stringify(events).includes("fake-interaction-token"));
      const [audit] = await db.query(
        "SELECT actor_id,action FROM audit_logs WHERE action LIKE 'discord-reply:%'",
      );
      assert.equal(audit.length, await count());
      assert.ok(
        audit.some(
          (row) =>
            row.actor_id === 2 &&
            row.action === "discord-reply:" + staffDiscord,
        ),
      );
      const worker = createDiscordWorker({ pool, config, log: () => {} });
      await worker.tick();
      await worker.tick();
      await worker.stop();
      assert.ok(
        botMessages.some(
          (message) =>
            message.components?.[0]?.components[0]?.custom_id === "cd:reply:1",
        ),
      );
      const publicLogin = await request(app).get("/login").expect(200);
      assert.ok(!publicLogin.text.includes("fake-replies-bot-token"));
    } finally {
      if (pool) await pool.end();
      await db.query("DROP DATABASE IF EXISTS `" + database + "`");
      await db.end();
    }
  },
);
