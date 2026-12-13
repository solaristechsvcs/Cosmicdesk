import { createHash } from "node:crypto";

export const snowflake = (value) =>
  typeof value === "string" && /^\d{17,20}$/.test(value);
export function discordApplication(config = {}) {
  const raw = config.discordApplication || {};
  return {
    enabled:
      raw.enabled === undefined
        ? process.env.DISCORD_REPLIES_ENABLED === "1"
        : raw.enabled === true,
    applicationId: String(
      raw.applicationId || process.env.DISCORD_APPLICATION_ID || "",
    ),
    publicKey: String(raw.publicKey || process.env.DISCORD_PUBLIC_KEY || ""),
    botToken: String(raw.botToken || process.env.DISCORD_BOT_TOKEN || ""),
    guildId: String(raw.guildId || process.env.DISCORD_GUILD_ID || ""),
    channelId: String(raw.channelId || process.env.DISCORD_CHANNEL_ID || ""),
  };
}
export function validateDiscordApplication(app) {
  if (
    !app.enabled ||
    ![app.applicationId, app.guildId, app.channelId].every(snowflake) ||
    !/^[a-fA-F0-9]{64}$/.test(app.publicKey) ||
    !app.botToken ||
    app.botToken.length > 500 ||
    /\s/.test(app.botToken)
  )
    throw new Error(
      "Configure the Discord application ID, public key, bot token, server ID and channel ID before enabling replies.",
    );
  return app;
}
const verifiedDestinations = new Map();
async function botRequest(url, options, { fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw Object.assign(new Error("Discord bot request failed or timed out."), {
      retryAfter: 30,
    });
  }
  if (response.ok) return response;
  let retryAfter = 30;
  if (response.status === 429) {
    try {
      const body = await response.json();
      retryAfter = Math.max(
        1,
        Math.min(86400, Math.ceil(Number(body.retry_after) || 30)),
      );
    } catch {}
  } else await response.body?.cancel();
  throw Object.assign(
    new Error("Discord bot returned HTTP " + response.status + "."),
    {
      retryAfter,
      permanent:
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429,
    },
  );
}
export async function sendBotNotification(
  config,
  payload,
  ticketId,
  { fetchImpl = fetch, now = Date.now } = {},
) {
  const app = validateDiscordApplication(discordApplication(config));
  const key = createHash("sha256")
    .update(
      [
        app.applicationId,
        app.publicKey,
        app.guildId,
        app.channelId,
        app.botToken,
      ].join(":"),
    )
    .digest("hex");
  const headers = {
    Authorization: "Bot " + app.botToken,
    "Content-Type": "application/json",
  };
  if ((verifiedDestinations.get(key) || 0) < now()) {
    const identity = await (
      await botRequest(
        "https://discord.com/api/v10/oauth2/applications/@me",
        { headers },
        { fetchImpl },
      )
    ).json();
    const channel = await (
      await botRequest(
        "https://discord.com/api/v10/channels/" + app.channelId,
        { headers },
        { fetchImpl },
      )
    ).json();
    if (
      identity.id !== app.applicationId ||
      String(identity.verify_key || "").toLowerCase() !==
        app.publicKey.toLowerCase() ||
      channel.id !== app.channelId ||
      channel.guild_id !== app.guildId
    )
      throw Object.assign(
        new Error(
          "Discord bot application or channel does not match the configured server.",
        ),
        { permanent: true, retryAfter: 30 },
      );
    verifiedDestinations.set(key, now() + 300000);
  }
  const body = { embeds: payload.embeds, allowed_mentions: { parse: [] } };
  if (ticketId)
    body.components = [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: "Reply to ticket",
            custom_id: "cd:reply:" + ticketId,
          },
        ],
      },
    ];
  const response = await botRequest(
    "https://discord.com/api/v10/channels/" + app.channelId + "/messages",
    { method: "POST", headers, body: JSON.stringify(body) },
    { fetchImpl },
  );
  await response.body?.cancel();
}
