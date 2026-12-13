import { esc, field, form, page } from "./views.js";
import { discordApplication, snowflake } from "./discord-application.js";

export function registerDiscordStaffRoutes(
  app,
  { pool, config, requireAdmin, route, fail },
) {
  const q = async (sql, args = []) => (await pool.execute(sql, args))[0];
  app.get(
    "/admin/discord-staff",
    requireAdmin,
    route(async (req, res) => {
      const application = discordApplication(config);
      const users = await q(
        "SELECT id,name,role FROM users WHERE role IN ('staff','admin') ORDER BY name",
      );
      const links = await q(
        "SELECT l.discord_user_id,l.user_id,u.name,u.role FROM discord_staff_links l JOIN users u ON u.id=l.user_id WHERE l.guild_id=? ORDER BY u.name",
        [application.guildId],
      );
      res.send(
        page(
          req,
          "Authorized Discord staff",
          "<article><h2>Link staff accounts</h2><p>Only accounts linked here can reply from Discord. Current staff roles and ticket department permissions are checked when opening and submitting each reply. A Discord server role alone grants no ticket access.</p><p>Configured server: " +
            esc(application.guildId || "Not configured") +
            "</p>" +
            form(
              req,
              "/admin/discord-staff",
              '<label>CosmicDesk staff account<select name="user_id" required>' +
                users
                  .map(
                    (user) =>
                      '<option value="' +
                      user.id +
                      '">' +
                      esc(user.name) +
                      " (" +
                      esc(user.role) +
                      ")</option>",
                  )
                  .join("") +
                "</select></label>" +
                field("Discord user ID", "discord_user_id"),
            ) +
            "</article>" +
            links
              .map(
                (link) =>
                  "<article><h2>" +
                  esc(link.name) +
                  "</h2><p>Discord ID: " +
                  esc(link.discord_user_id) +
                  " · Current role: " +
                  esc(link.role) +
                  "</p>" +
                  form(
                    req,
                    "/admin/discord-staff/remove",
                    '<input type="hidden" name="discord_user_id" value="' +
                      esc(link.discord_user_id) +
                      '">',
                  ) +
                  "</article>",
              )
              .join(""),
        ),
      );
    }),
  );
  app.post(
    "/admin/discord-staff",
    requireAdmin,
    route(async (req, res) => {
      const application = discordApplication(config);
      if (!snowflake(application.guildId))
        return fail(res, req, "Configure the Discord server ID first.");
      if (!snowflake(req.body.discord_user_id))
        return fail(res, req, "Enter a Discord user ID of 17–20 digits.");
      const [user] = await q(
        "SELECT id FROM users WHERE id=? AND role IN ('staff','admin')",
        [req.body.user_id || 0],
      );
      if (!user)
        return fail(
          res,
          req,
          "Choose an active staff or administrator account.",
        );
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.execute(
          "INSERT INTO discord_staff_links(guild_id,discord_user_id,user_id) VALUES (?,?,?)",
          [application.guildId, req.body.discord_user_id, user.id],
        );
        await conn.execute(
          "INSERT INTO audit_logs(actor_id,action) VALUES (?,?)",
          [
            req.session.user.id,
            "discord-link:" + req.body.discord_user_id + ":" + user.id,
          ],
        );
        await conn.commit();
      } catch (error) {
        await conn.rollback();
        if (error.code === "ER_DUP_ENTRY")
          return fail(
            res,
            req,
            "That Discord user or staff account is already linked. Remove the existing link first.",
          );
        throw error;
      } finally {
        conn.release();
      }
      res.redirect("/admin/discord-staff");
    }),
  );
  app.post(
    "/admin/discord-staff/remove",
    requireAdmin,
    route(async (req, res) => {
      const application = discordApplication(config);
      if (!snowflake(req.body.discord_user_id))
        return fail(res, req, "Invalid Discord user ID.");
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.execute(
          "DELETE FROM discord_staff_links WHERE guild_id=? AND discord_user_id=?",
          [application.guildId, req.body.discord_user_id],
        );
        await conn.execute(
          "INSERT INTO audit_logs(actor_id,action) VALUES (?,?)",
          [req.session.user.id, "discord-unlink:" + req.body.discord_user_id],
        );
        await conn.commit();
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally {
        conn.release();
      }
      res.redirect("/admin/discord-staff");
    }),
  );
}
