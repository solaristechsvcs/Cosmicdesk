# Reply to CosmicDesk tickets from Discord

CosmicDesk now hosts the Discord application interaction handler itself. A bot posts new alerts with a **Reply to ticket** button; the button opens a public-reply modal. There is no separate bot service, Gateway connection, slash command or Message Content intent to run. Existing ordinary webhooks still work for one-way notifications when application replies are disabled.

## 1. Install the update

Restart Wisp with `node server.js`. The updater installs the latest main and migration 005. The migration adds Discord staff links and expiring reply-form records without changing existing tickets or webhook settings. Your config.js is preserved, so add the configuration below yourself.

## 2. Create and install your Discord application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications), create an application (for example CosmicDesk), and keep its **General Information** page available.
2. Copy its **Application ID** and **Public Key**. Under **Bot**, create/reset and copy its bot token. These three values must belong to the same application. Keep the token in private config.js or your Wisp process environment.
3. Install the bot in your Discord server using the OAuth2 URL Generator (`bot` scope) or the application's Guild Install flow. Grant **View Channel**, **Send Messages** and **Embed Links**. Do not grant Administrator. Permission integer: `19456`.
4. Select a normal text channel for ticket alerts and allow the bot these same permissions in that channel's overrides.
5. Enable Discord Developer Mode, then copy the **Server ID**, **Channel ID**, and each approved staff member's **User ID** from Discord's context menus. Use IDs, not display names.

An equivalent invite URL is:

```text
https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot&permissions=19456&guild_id=YOUR_SERVER_ID&disable_guild_select=true
```

The bot may appear offline because it uses HTTP interactions rather than a persistent Gateway connection. That does not prevent buttons or replies from working.

## 3. Add this snippet to private config.js

Add the `discordApplication` property **inside your existing `export default { ... }` object**, with a comma after the previous property. Replace every placeholder. Keep all existing database/session/port settings.

```js
discordApplication: {
  enabled: true,
  applicationId: "YOUR_APPLICATION_ID",
  publicKey: "YOUR_PUBLIC_KEY",
  botToken: "YOUR_BOT_TOKEN",
  guildId: "YOUR_SERVER_ID",
  channelId: "YOUR_TICKET_CHANNEL_ID"
}
```

Alternatively use `botToken: process.env.DISCORD_BOT_TOKEN` and set that secret in the Wisp process environment. All fields can also be supplied through DISCORD_REPLIES_ENABLED=1, DISCORD_APPLICATION_ID, DISCORD_PUBLIC_KEY, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID and DISCORD_CHANNEL_ID when the corresponding config.js fields are absent. `.env` files are not automatically loaded. config.example.js shows the environment-based version.

Restart Wisp after editing config.js. Keep the token out of GitHub and public screenshots. The application verifies that the token's application/public key and channel/server match before posting button messages.

## 4. Register the HTTPS interaction endpoint

In the application's **General Information** page, set **Interactions Endpoint URL** to:

```text
https://YOUR-HELPDESK-DOMAIN/discord/interactions
```

Save it after the updated server is running with the correct Application ID/Public Key. Discord sends a signed PING and CosmicDesk replies with PONG. The endpoint must be reachable over public HTTPS with no login redirect, CAPTCHA or browser challenge. Use your existing Wisp reverse proxy; no extra port is required. Discord's signature headers and the original request body must reach the application unchanged.

If Discord rejects the URL, check the public key/application ID, public HTTPS reachability, and Wisp logs. Invalid or stale signatures are intentionally rejected with HTTP 401. Interaction settings are described in [Discord's official interaction documentation](https://github.com/discord/discord-api-docs/blob/main/developers/interactions/receiving-and-responding.mdx).

## 5. Authorize staff in CosmicDesk

1. Sign in to CosmicDesk as an administrator.
2. Open **Notifications**, then **Manage authorized Discord staff** (`/admin/discord-staff`).
3. Select the correct CosmicDesk staff account and enter that person's Discord User ID. Save the link. Each Discord ID and each staff account can have one mapping in the configured server.
4. Assign the staff account the correct departments using existing staff administration. Administrators have access across departments; ordinary staff only have their assigned department access.
5. Keep **Enable ticket notifications** selected in Notifications. A webhook URL is optional in application-bot mode. Save the helpdesk public address for ticket links.

No one is authorized by default. Discord server roles, including Administrator, do not grant CosmicDesk ticket access. Both opening and submitting the modal check the linked account's current role and department access. Removing a link, demoting the user, or moving a ticket outside their departments prevents an existing open form from posting. The checks do not trust Discord display names or author IDs supplied in form data.

## 6. Verify the full flow

1. Click **Send test notification** in CosmicDesk. This checks bot credentials, channel/server and posting permission. The test message has no ticket button because it is not associated with a ticket.
2. Open a new test ticket or change an existing ticket. A new bot alert should include **Reply to ticket**. Old webhook messages are not retrofitted with buttons.
3. Use the button from an approved linked staff account. Enter and submit a clearly marked test reply. You receive a private confirmation, and the customer-facing ticket thread shows the reply under the linked staff member's CosmicDesk name.
4. Verify an unlinked account cannot open the form, and that staff cannot reply to tickets outside their departments.

## Reply behavior and limits

- Every modal reply is a **public customer reply**, not an internal note. The modal labels this explicitly. Text only, 1–4000 characters; no Discord attachment forwarding.
- Replies use the linked staff account as author and create an audit event. They use the same transaction as the corresponding Discord reply notification, so a failed transaction creates no partial reply.
- Forms expire after 10 minutes and are bound to the original Discord user, server, channel, ticket and staff account. Each form can post at most once, including duplicate/concurrent interaction deliveries.
- Role, link and department permissions are rechecked and locked at submission time. Signature/timestamp checks run before interaction JSON is trusted.
- Discord submissions are immediately acknowledged privately, then the saved result is sent through Discord's private interaction response. The reply text itself is never repeated in channel alerts.
- If a confirmation cannot reach Discord, check the ticket before opening a new form: the reply may already be saved. Retrying the same form does not duplicate a saved reply. A process crash before the save completes can leave no reply; inspect the ticket and open a new form if needed.
- Staff can reply to a closed ticket, matching the web interface. A reply does not automatically reopen it.
- `enabled: false` disables Discord reply interactions and returns outgoing alerts to the saved normal webhook, if one is configured. The Notifications enable checkbox controls outgoing alerts separately; staff mappings and app configuration control incoming replies.
- Buttons can be seen by anyone who can see the channel message. Unauthorized clicks receive a private denial and cannot post to the ticket.

Sources: [Discord webhook component limitations](https://github.com/discord/discord-api-docs/blob/main/developers/resources/webhook.mdx), [interaction signatures/responses](https://github.com/discord/discord-api-docs/blob/main/developers/interactions/receiving-and-responding.mdx), [modal components](https://github.com/discord/discord-api-docs/blob/main/developers/components/using-modal-components.mdx), [application identity and verify_key](https://github.com/discord/discord-api-docs/blob/main/developers/resources/application.mdx).
