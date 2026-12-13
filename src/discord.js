import {
  discordApplication,
  sendBotNotification,
  validateDiscordApplication,
} from "./discord-application.js";
export function webhookUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error("Enter a valid Discord webhook URL.");
  }
  if (
    url.protocol !== "https:" ||
    !["discord.com", "discordapp.com"].includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/api\/(?:v10\/)?webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
  )
    throw new Error(
      "Use an HTTPS Discord webhook URL copied from your channel settings.",
    );
  if (
    [...url.searchParams.keys()].some((key) => key !== "thread_id") ||
    url.searchParams.getAll("thread_id").length > 1 ||
    (url.searchParams.has("thread_id") &&
      !/^\d+$/.test(url.searchParams.get("thread_id")))
  )
    throw new Error(
      "Only a numeric thread_id is supported in the webhook URL.",
    );
  url.hostname = "discord.com";
  url.pathname = url.pathname.replace(/\/$/, "");
  if (url.href.length > 500)
    throw new Error("Discord webhook URL is too long.");
  return url.href;
}

export async function queueDiscordEvent(
  conn,
  { ticketId, event = "created", actor = "", changes = [] },
) {
  const [[ticket]] = await conn.execute(
    "SELECT t.id,t.subject,t.priority,t.status,d.name department FROM tickets t JOIN departments d ON d.id=t.department_id WHERE t.id=?",
    [ticketId],
  );
  if (!ticket) throw new Error("Cannot queue activity for a missing ticket.");
  const data = {
    ticket: {
      id: ticket.id,
      subject: ticket.subject,
      priority: ticket.priority,
      status: ticket.status,
      department: ticket.department,
    },
    actor,
    changes,
    occurredAt: new Date().toISOString(),
  };
  await conn.execute(
    "INSERT INTO discord_notifications(ticket_id,event_type,event_data) VALUES (?,?,?)",
    [ticketId, event, JSON.stringify(data)],
  );
}
export function notificationPayload(
  ticket,
  publicUrl,
  { test = false, event = "created", data = null } = {},
) {
  const snapshot = data?.ticket || ticket;
  const labels = {
    created: "New ticket",
    reply: "New reply on ticket",
    assignment: "Assignment changed on ticket",
    priority: "Priority changed on ticket",
    status: "Status changed on ticket",
    department: "Department changed on ticket",
    updated: "Ticket updated",
  };
  const embed = test
    ? {
        title: "CosmicDesk webhook test",
        description:
          "Discord notifications are connected. Enabled ticket activity will appear here.",
        color: 0x6554b4,
      }
    : {
        title: (labels[event] || labels.updated) + " #" + snapshot.id,
        description: String(snapshot.subject).slice(0, 200),
        color: 0x6554b4,
        fields: [
          {
            name: "Department",
            value: String(snapshot.department || "Support").slice(0, 100),
            inline: true,
          },
          {
            name: "Priority",
            value: String(snapshot.priority || "normal"),
            inline: true,
          },
          {
            name: "Status",
            value: String(snapshot.status || "open"),
            inline: true,
          },
        ],
        footer: { text: "CosmicDesk · Staff sign-in required" },
        timestamp: data?.occurredAt || new Date().toISOString(),
      };
  if (!test) {
    for (const change of (Array.isArray(data?.changes)
      ? data.changes
      : []
    ).slice(0, 8))
      if (
        ["Status", "Priority", "Department", "Assigned to"].includes(
          change.name,
        )
      )
        embed.fields.push({
          name: change.name + " change",
          value:
            String(change.from ?? "Unassigned").slice(0, 120) +
            " → " +
            String(change.to ?? "Unassigned").slice(0, 120),
          inline: false,
        });
    if (data?.actor)
      embed.fields.push({
        name: event === "reply" ? "Reply from" : "Changed by",
        value: String(data.actor).slice(0, 120),
        inline: true,
      });
    try {
      const base = new URL(publicUrl);
      if (
        ["http:", "https:"].includes(base.protocol) &&
        !base.username &&
        !base.password
      )
        embed.url = new URL(
          "/tickets/" + encodeURIComponent(snapshot.id),
          base,
        ).href;
    } catch {
      /* Missing public URL does not prevent delivery. */
    }
  }
  return {
    username: "CosmicDesk",
    allowed_mentions: { parse: [] },
    embeds: [embed],
  };
}
export async function sendDiscord(url, payload, { fetchImpl = fetch } = {}) {
  const destination = new URL(webhookUrl(url));
  destination.searchParams.set("wait", "true");
  let response;
  try {
    response = await fetchImpl(destination.href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw Object.assign(new Error("Discord request failed or timed out."), {
      retryAfter: 30,
    });
  }
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  let retryAfter = 30;
  if (response.status === 429) {
    try {
      const body = await response.json();
      retryAfter = Math.max(
        1,
        Math.min(
          86400,
          Math.ceil(
            Number(body.retry_after) ||
              Number(response.headers.get("retry-after")) ||
              30,
          ),
        ),
      );
    } catch {
      /* Default retry delay. */
    }
  } else await response.body?.cancel();
  throw Object.assign(
    new Error("Discord returned HTTP " + response.status + "."),
    {
      retryAfter,
      permanent:
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429,
    },
  );
}

export function createDiscordWorker({
  pool,
  config = {},
  fetchImpl = fetch,
  log = console.warn,
}) {
  let busy = false,
    timer = null,
    inflight = Promise.resolve(),
    stopping = false;
  const q = async (sql, args = []) => (await pool.execute(sql, args))[0];
  async function processBatch() {
    if (busy || stopping) return;
    busy = true;
    try {
      const settings = Object.fromEntries(
        (
          await q(
            "SELECT setting_key,setting_value FROM settings WHERE setting_key IN ('discord_enabled','discord_webhook_url','discord_public_url')",
          )
        ).map((row) => [row.setting_key, row.setting_value]),
      );
      if (
        settings.discord_enabled !== "1" ||
        (!settings.discord_webhook_url && !discordApplication(config).enabled)
      )
        return;
      // Validate before claiming work; the stored secret never appears in logs or job errors.
      try {
        if (discordApplication(config).enabled)
          validateDiscordApplication(discordApplication(config));
        else webhookUrl(settings.discord_webhook_url);
      } catch {
        log(
          "[discord] Discord delivery configuration is invalid; check private application settings or the saved webhook.",
        );
        return;
      }
      await q(
        "UPDATE discord_notifications SET failed=1,leased_until=NULL,last_error='Delivery interrupted after five attempts.' WHERE failed=0 AND delivered_at IS NULL AND attempts>=5 AND (leased_until IS NULL OR leased_until<NOW())",
      );
      for (let count = 0; count < 10 && !stopping; count++) {
        const conn = await pool.getConnection();
        let job;
        try {
          await conn.beginTransaction();
          const [rows] = await conn.execute(
            "SELECT id,ticket_id,attempts,event_type,event_data FROM discord_notifications WHERE failed=0 AND delivered_at IS NULL AND next_attempt_at<=NOW() AND (leased_until IS NULL OR leased_until<NOW()) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED",
          );
          job = rows[0];
          if (job)
            await conn.execute(
              "UPDATE discord_notifications SET attempts=attempts+1,leased_until=DATE_ADD(NOW(),INTERVAL 60 SECOND) WHERE id=?",
              [job.id],
            );
          await conn.commit();
        } catch (error) {
          await conn.rollback();
          throw error;
        } finally {
          conn.release();
        }
        if (!job) break;
        const [ticket] = await q(
          "SELECT t.id,t.subject,t.priority,t.status,d.name department FROM tickets t JOIN departments d ON d.id=t.department_id WHERE t.id=?",
          [job.ticket_id],
        );
        if (!ticket) continue; // A deleted ticket cascades the queued event.
        const eventData =
          typeof job.event_data === "string"
            ? JSON.parse(job.event_data)
            : job.event_data;
        try {
          await sendTicketNotification({
            config,
            webhook: settings.discord_webhook_url,
            payload: notificationPayload(
              ticket,
              settings.discord_public_url || config.publicUrl,
              { event: job.event_type || "created", data: eventData },
            ),
            ticketId: ticket.id,
            fetchImpl,
          });
          await q(
            "UPDATE discord_notifications SET delivered_at=NOW(),leased_until=NULL,last_error=NULL WHERE id=?",
            [job.id],
          );
        } catch (error) {
          if (!error.retryAfter && !error.permanent) throw error;
          const failed = error.permanent || Number(job.attempts) + 1 >= 5;
          const delay = Math.max(
            error.retryAfter || 30,
            Math.min(3600, 30 * 2 ** Number(job.attempts)),
          );
          // Only our fixed, sanitized messages are persisted. Never store response bodies/URLs.
          await q(
            "UPDATE discord_notifications SET failed=?,leased_until=NULL,next_attempt_at=DATE_ADD(NOW(),INTERVAL ? SECOND),last_error=? WHERE id=?",
            [failed ? 1 : 0, delay, error.message, job.id],
          );
          log("[discord] Ticket #" + job.ticket_id + ": " + error.message);
          // Honor this webhook's rate limit for the whole batch, not just this ticket.
          if (error.retryAfter && !error.permanent) {
            await q(
              "UPDATE discord_notifications SET next_attempt_at=GREATEST(next_attempt_at,DATE_ADD(NOW(),INTERVAL ? SECOND)) WHERE failed=0 AND delivered_at IS NULL",
              [delay],
            );
            break;
          }
        }
      }
    } catch {
      log(
        "[discord] Notification worker could not process its queue; it will retry.",
      );
    } finally {
      busy = false;
    }
  }
  const tick = () => {
    if (busy || stopping) return inflight;
    inflight = processBatch();
    return inflight;
  };
  return {
    tick,
    start() {
      if (timer) return;
      stopping = false;
      timer = setInterval(tick, 5000);
      timer.unref();
      void tick();
    },
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = null;
      await inflight;
    },
  };
}

export async function sendTicketNotification({
  config = {},
  webhook,
  payload,
  ticketId,
  fetchImpl = fetch,
}) {
  if (discordApplication(config).enabled)
    return sendBotNotification(config, payload, ticketId, { fetchImpl });
  return sendDiscord(webhook, payload, { fetchImpl });
}
