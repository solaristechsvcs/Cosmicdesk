import { esc, field, form, page } from "./views.js";
import {
  webhookUrl,
  notificationPayload,
  sendTicketNotification,
} from "./discord.js";
import {
  discordApplication,
  validateDiscordApplication,
} from "./discord-application.js";

export function registerNotificationRoutes(
  app,
  { pool, config, requireAdmin, route, fail },
) {
  const q = async (sql, args = []) => (await pool.execute(sql, args))[0];
  async function settings() {
    return Object.fromEntries(
      (
        await q(
          "SELECT setting_key,setting_value FROM settings WHERE setting_key IN ('discord_enabled','discord_webhook_url','discord_public_url')",
        )
      ).map((row) => [row.setting_key, row.setting_value]),
    );
  }
  app.get(
    "/admin/notifications",
    requireAdmin,
    route(async (req, res) => {
      const saved = await settings();
      const bot = discordApplication(config);
      let appReady = false;
      try {
        validateDiscordApplication(bot);
        appReady = true;
      } catch {}
      const [counts] = await q(
        "SELECT SUM(delivered_at IS NULL AND failed=0) pending,SUM(delivered_at IS NOT NULL) delivered,SUM(failed=1) failed FROM discord_notifications",
      );
      const recent = await q(
        "SELECT ticket_id,event_type,attempts,delivered_at,failed,last_error FROM discord_notifications ORDER BY id DESC LIMIT 10",
      );
      const notices = {
        saved: "Notification settings saved.",
        tested: "Test notification sent to Discord.",
        retry: "Failed notifications queued for another attempt.",
      };
      const body =
        (typeof req.query.notice === "string" &&
        Object.hasOwn(notices, req.query.notice)
          ? '<p role="status">' + notices[req.query.notice] + "</p>"
          : "") +
        "<article><h2>Discord · Ticket activity alerts</h2><p>Send alerts for new tickets, public replies, assignments, priority/status changes, and department transfers. Alerts include ticket details and a staff sign-in link. Internal notes, message bodies, and attachments stay in CosmicDesk.</p><p>Webhook: " +
        (saved.discord_webhook_url ? "Saved (hidden)" : "Not configured") +
        "</p>" +
        form(
          req,
          "/admin/notifications",
          '<label><input type="checkbox" name="enabled" value="1" ' +
            (saved.discord_enabled === "1" ? "checked" : "") +
            "> Enable ticket notifications</label>" +
            field(
              "Discord webhook URL (leave blank to keep the saved URL)",
              "webhook_url",
              "password",
              false,
            ) +
            field(
              "Helpdesk public URL (for ticket links)",
              "public_url",
              "url",
              false,
              saved.discord_public_url || config.publicUrl || "",
            ) +
            '<label><input type="checkbox" name="clear_webhook" value="1"> Remove saved webhook and disable notifications</label>',
        ) +
        "</article>" +
        "<article><h2>Check your connection</h2><p>Save a webhook first, then send a test message to its channel. Set the helpdesk public URL above so alerts link to your ticket workspace.</p>" +
        form(req, "/admin/notifications/test", "") +
        "</article>" +
        "<article><h2>Delivery status</h2><p>" +
        Number(counts.pending || 0) +
        " queued · " +
        Number(counts.delivered || 0) +
        " delivered · " +
        Number(counts.failed || 0) +
        " failed</p>" +
        form(
          req,
          "/admin/notifications/retry",
          "<p>Retry failed alerts after fixing your webhook. Pending alerts resume when notifications are enabled.</p>",
        ) +
        recent
          .map(
            (job) =>
              '<p><a href="/tickets/' +
              job.ticket_id +
              '">Ticket #' +
              job.ticket_id +
              "</a> · " +
              esc(job.event_type || "created") +
              " · " +
              (job.delivered_at
                ? "Delivered"
                : job.failed
                  ? "Failed"
                  : "Queued") +
              " · Attempts: " +
              Number(job.attempts) +
              (job.last_error ? " · " + esc(job.last_error) : "") +
              "</p>",
          )
          .join("") +
        "</article>";
      const botInfo =
        "<article><h2>Reply to ticket from Discord</h2><p>Application bot: " +
        (appReady
          ? "Configured"
          : bot.enabled
            ? "Incomplete configuration"
            : "Disabled") +
        '. Bot messages include a reply button; normal webhooks remain available for one-way alerts.</p><p><a href="/admin/discord-staff">Manage authorized Discord staff</a></p><p>Interactions endpoint: <code>/discord/interactions</code>. Configure your application in private config.js using the setup guide.</p></article>';
      res.send(page(req, "Notifications", botInfo + body));
    }),
  );
  app.post(
    "/admin/notifications",
    requireAdmin,
    route(async (req, res) => {
      const current = await settings();
      let url = current.discord_webhook_url || "";
      if (req.body.clear_webhook === "1") url = "";
      else if (req.body.webhook_url?.trim()) {
        try {
          url = webhookUrl(req.body.webhook_url);
        } catch (error) {
          return fail(res, req, error.message);
        }
      }
      let publicUrl =
        req.body.public_url === undefined
          ? current.discord_public_url || ""
          : req.body.public_url.trim();
      if (publicUrl) {
        try {
          const parsed = new URL(publicUrl);
          if (
            !["http:", "https:"].includes(parsed.protocol) ||
            parsed.username ||
            parsed.password ||
            parsed.search ||
            parsed.hash ||
            parsed.href.length > 500
          )
            throw Error();
          publicUrl = parsed.origin;
        } catch {
          return fail(
            res,
            req,
            "Enter your helpdesk HTTP or HTTPS address without a query or password.",
          );
        }
      }
      const enabled =
        req.body.clear_webhook !== "1" && req.body.enabled === "1";
      if (enabled && !url && !discordApplication(config).enabled)
        return fail(
          res,
          req,
          "Save a Discord webhook URL before enabling notifications.",
        );
      if (enabled && discordApplication(config).enabled) {
        try {
          validateDiscordApplication(discordApplication(config));
        } catch (error) {
          return fail(res, req, error.message);
        }
      }
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const [key, value] of [
          ["discord_enabled", enabled ? "1" : "0"],
          ["discord_webhook_url", url],
          ["discord_public_url", publicUrl],
        ])
          await conn.execute(
            "INSERT INTO settings(setting_key,setting_value) VALUES (?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)",
            [key, value],
          );
        await conn.execute(
          "INSERT INTO audit_logs(actor_id,action) VALUES (?,?)",
          [
            req.session.user.id,
            "discord-settings:" + (enabled ? "enabled" : "disabled"),
          ],
        );
        await conn.commit();
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally {
        conn.release();
      }
      res.redirect("/admin/notifications?notice=saved");
    }),
  );
  app.post(
    "/admin/notifications/test",
    requireAdmin,
    route(async (req, res) => {
      const current = await settings();
      if (!current.discord_webhook_url && !discordApplication(config).enabled)
        return fail(res, req, "Save your webhook URL before sending a test.");
      try {
        await sendTicketNotification({
          config,
          webhook: current.discord_webhook_url,
          payload: notificationPayload(null, config.publicUrl, { test: true }),
        });
      } catch (error) {
        return fail(
          res,
          req,
          "Test notification failed. " + error.message,
          502,
        );
      }
      res.redirect("/admin/notifications?notice=tested");
    }),
  );
  app.post(
    "/admin/notifications/retry",
    requireAdmin,
    route(async (req, res) => {
      await q(
        "UPDATE discord_notifications SET failed=0,attempts=0,next_attempt_at=NOW(),leased_until=NULL,last_error=NULL WHERE failed=1 AND (leased_until IS NULL OR leased_until<NOW())",
      );
      res.redirect("/admin/notifications?notice=retry");
    }),
  );
}
