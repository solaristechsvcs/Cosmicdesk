import express from "express";
import { createPublicKey, createHmac, createHash, verify } from "node:crypto";
import {
  discordApplication,
  validateDiscordApplication,
  snowflake,
} from "./discord-application.js";
import { queueDiscordEvent } from "./discord.js";

const privateMessage = (content) => ({
  type: 4,
  data: { content, flags: 64, allowed_mentions: { parse: [] } },
});
const hash = (value) => createHash("sha256").update(value).digest("hex");
export function verifyInteraction(
  raw,
  signature,
  timestamp,
  publicKey,
  now = Date.now(),
) {
  if (
    !Buffer.isBuffer(raw) ||
    !/^[a-fA-F0-9]{128}$/.test(signature || "") ||
    !/^\d{9,12}$/.test(timestamp || "") ||
    !/^[a-fA-F0-9]{64}$/.test(publicKey || "")
  )
    return false;
  if (Math.abs(now - Number(timestamp) * 1000) > 300000) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(publicKey, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.concat([Buffer.from(timestamp), raw]),
      key,
      Buffer.from(signature, "hex"),
    );
  } catch {
    return false;
  }
}
function replyValue(data) {
  const values = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.custom_id === "reply_body") values.push(node.value);
    if (Array.isArray(node.components)) node.components.forEach(walk);
    if (node.component) walk(node.component);
  };
  walk(data);
  return values.length === 1 && typeof values[0] === "string"
    ? values[0].trim()
    : "";
}
function context(payload, app) {
  const id = payload.member?.user?.id;
  return (
    payload.application_id === app.applicationId &&
    payload.guild_id === app.guildId &&
    payload.channel_id === app.channelId &&
    snowflake(id) &&
    snowflake(payload.id) &&
    !payload.member?.user?.bot
  );
}
async function authorized(db, app, userId, ticket, { lock = false } = {}) {
  const [rows] = await db.execute(
    "SELECT u.id,u.name,u.role FROM discord_staff_links l JOIN users u ON u.id=l.user_id WHERE l.guild_id=? AND l.discord_user_id=?" +
      (lock ? " FOR SHARE" : ""),
    [app.guildId, userId],
  );
  const staff = rows[0];
  if (!staff || !["staff", "admin"].includes(staff.role) || !ticket)
    return null;
  if (staff.role !== "admin") {
    const [membership] = await db.execute(
      "SELECT department_id FROM staff_departments WHERE user_id=? AND department_id=?" +
        (lock ? " FOR SHARE" : ""),
      [staff.id, ticket.department_id],
    );
    if (!membership.length) return null;
  }
  return staff;
}
export function createDiscordInteractions({
  pool,
  config,
  fetchImpl = fetch,
  now = Date.now,
  log = console.warn,
}) {
  const pending = new Set();
  const track = (promise) => {
    pending.add(promise);
    promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  };
  const q = async (sql, args = []) => (await pool.execute(sql, args))[0];
  async function openModal(payload, app, ticketId) {
    const [ticket] = await q("SELECT * FROM tickets WHERE id=?", [ticketId]);
    const userId = payload.member.user.id,
      staff = await authorized(pool, app, userId, ticket);
    if (!staff)
      return privateMessage(
        "You are not authorized to reply to this ticket. Ask a CosmicDesk administrator to link your Discord account and grant department access.",
      );
    // Deterministic per click, but unpredictable without the private session secret.
    const nonce = createHmac("sha256", config.sessionSecret)
      .update([app.applicationId, payload.id, userId, ticketId].join(":"))
      .digest("hex");
    await q(
      "DELETE FROM discord_reply_forms WHERE expires_at<DATE_SUB(NOW(),INTERVAL 1 DAY)",
    );
    await q(
      "INSERT INTO discord_reply_forms(nonce_hash,guild_id,channel_id,discord_user_id,staff_id,ticket_id,expires_at) VALUES (?,?,?,?,?,?,DATE_ADD(NOW(),INTERVAL 10 MINUTE)) ON DUPLICATE KEY UPDATE nonce_hash=nonce_hash",
      [hash(nonce), app.guildId, app.channelId, userId, staff.id, ticket.id],
    );
    return {
      type: 9,
      data: {
        custom_id: "cd:modal:" + nonce,
        title: "Reply to ticket #" + ticket.id,
        components: [
          {
            type: 18,
            label: "Public reply (visible to the customer)",
            description:
              "Your reply is posted under your linked CosmicDesk staff account.",
            component: {
              type: 4,
              custom_id: "reply_body",
              style: 2,
              required: true,
              min_length: 1,
              max_length: 4000,
            },
          },
        ],
      },
    };
  }
  async function saveReply(payload, app, nonce, body) {
    const userId = payload.member.user.id;
    const [preview] = await q(
      "SELECT ticket_id FROM discord_reply_forms WHERE nonce_hash=?",
      [hash(nonce)],
    );
    if (!preview)
      return "This reply form is invalid or expired. Open a new form from the ticket alert.";
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[ticket]] = await conn.execute(
        "SELECT * FROM tickets WHERE id=? FOR UPDATE",
        [preview.ticket_id],
      );
      const [[form]] = await conn.execute(
        "SELECT * FROM discord_reply_forms WHERE nonce_hash=? AND expires_at>NOW() FOR UPDATE",
        [hash(nonce)],
      );
      if (
        !form ||
        !ticket ||
        form.guild_id !== app.guildId ||
        form.channel_id !== app.channelId ||
        form.discord_user_id !== userId
      ) {
        await conn.rollback();
        return "This reply form is invalid or expired. Open a new form from the ticket alert.";
      }
      const staff = await authorized(conn, app, userId, ticket, { lock: true });
      if (!staff || String(staff.id) !== String(form.staff_id)) {
        await conn.rollback();
        return "You are no longer authorized to reply to this ticket. No reply was posted.";
      }
      if (form.used_at) {
        await conn.rollback();
        return "This form was already submitted. No duplicate reply was posted.";
      }
      const [message] = await conn.execute(
        "INSERT INTO ticket_messages(ticket_id,author_id,author_name,body,internal_note) VALUES (?,?,?,?,0)",
        [ticket.id, staff.id, staff.name, body],
      );
      await conn.execute("UPDATE tickets SET updated_at=NOW() WHERE id=?", [
        ticket.id,
      ]);
      await conn.execute(
        "INSERT INTO audit_logs(actor_id,action,ticket_id) VALUES (?,?,?)",
        [staff.id, "discord-reply:" + userId, ticket.id],
      );
      const [[enabled]] = await conn.execute(
        "SELECT setting_value FROM settings WHERE setting_key='discord_enabled'",
      );
      if (enabled?.setting_value === "1")
        await queueDiscordEvent(conn, {
          ticketId: ticket.id,
          event: "reply",
          actor: staff.name,
        });
      await conn.execute(
        "UPDATE discord_reply_forms SET used_at=NOW(),submission_id=?,message_id=? WHERE nonce_hash=?",
        [payload.id, message.insertId, hash(nonce)],
      );
      await conn.commit();
      return (
        "Public reply posted to ticket #" +
        ticket.id +
        " as " +
        staff.name +
        "."
      );
    } catch (error) {
      await conn.rollback();
      if (error.code === "ER_DUP_ENTRY")
        return "This submission was already processed. Check the ticket before sending another reply.";
      throw error;
    } finally {
      conn.release();
    }
  }
  async function submitAndConfirm(payload, app, nonce, body) {
    let message;
    try {
      message = await saveReply(payload, app, nonce, body);
    } catch {
      message =
        "The reply could not be saved. Check the ticket and open a new reply form to try again.";
      log("[discord] A reply transaction failed; no reply was committed.");
    }
    try {
      const response = await fetchImpl(
        "https://discord.com/api/v10/webhooks/" +
          app.applicationId +
          "/" +
          encodeURIComponent(payload.token) +
          "/messages/@original",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: message,
            allowed_mentions: { parse: [] },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        },
      );
      await response.body?.cancel();
      if (!response.ok) throw Error();
    } catch {
      log(
        "[discord] Reply confirmation could not be delivered; check the ticket for its saved state.",
      );
    }
  }
  async function handle(req, res) {
    const app = discordApplication(config);
    if (
      !/^[a-fA-F0-9]{64}$/.test(app.publicKey) ||
      !snowflake(app.applicationId)
    )
      return res.status(503).send("Discord application is not configured.");
    if (
      !verifyInteraction(
        req.body,
        req.get("X-Signature-Ed25519"),
        req.get("X-Signature-Timestamp"),
        app.publicKey,
        now(),
      )
    )
      return res.status(401).send("Invalid Discord signature.");
    let payload;
    try {
      payload = JSON.parse(req.body.toString("utf8"));
    } catch {
      return res.status(400).send("Invalid Discord JSON.");
    }
    if (!payload || typeof payload !== "object")
      return res.status(400).send("Invalid Discord interaction.");
    if (payload.application_id && payload.application_id !== app.applicationId)
      return res.status(403).send("Wrong Discord application.");
    if (payload.type === 1) return res.json({ type: 1 });
    try {
      validateDiscordApplication(app);
    } catch {
      return res.json(
        privateMessage(
          "Discord ticket replies are not enabled or fully configured.",
        ),
      );
    }
    if (!context(payload, app))
      return res.json(
        privateMessage(
          "Replies are only allowed from authorized staff in the configured Discord server and channel.",
        ),
      );
    if (payload.type === 3 && payload.data?.component_type === 2) {
      const match = /^cd:reply:([1-9]\d{0,19})$/.exec(
        payload.data?.custom_id || "",
      );
      if (!match || BigInt(match[1]) > 18446744073709551615n)
        return res.json(privateMessage("This ticket button is not supported."));
      let timer;
      try {
        const result = await Promise.race([
          track(openModal(payload, app, match[1])),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error("timeout")), 2400);
            timer.unref();
          }),
        ]);
        return res.json(result);
      } catch {
        return res.json(
          privateMessage(
            "The staff/ticket check could not finish. Please try again.",
          ),
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (payload.type === 5) {
      const match = /^cd:modal:([a-f0-9]{64})$/.exec(
        payload.data?.custom_id || "",
      );
      const body = replyValue(payload.data);
      if (
        !match ||
        !body ||
        body.length > 4000 ||
        typeof payload.token !== "string" ||
        !/^[A-Za-z0-9._-]{1,1000}$/.test(payload.token)
      )
        return res.json(
          privateMessage(
            "Enter a public reply of 1–4000 characters using a valid ticket reply form.",
          ),
        );
      // Acknowledge before DB work to meet Discord's three-second deadline.
      res.json({ type: 5, data: { flags: 64 } });
      track(submitAndConfirm(payload, app, match[1], body));
      return;
    }
    return res.json(privateMessage("This Discord action is not supported."));
  }
  return {
    handle,
    async drain() {
      await Promise.allSettled([...pending]);
    },
  };
}
export function registerDiscordInteractions(app, { pool, config }) {
  const handler = createDiscordInteractions({ pool, config });
  app.post(
    "/discord/interactions",
    express.raw({ type: "application/json", limit: "64kb" }),
    (req, res, next) => handler.handle(req, res).catch(next),
  );
  return handler;
}
