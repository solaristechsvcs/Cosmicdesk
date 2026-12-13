CREATE TABLE IF NOT EXISTS discord_staff_links (
 guild_id VARCHAR(20) NOT NULL,
 discord_user_id VARCHAR(20) NOT NULL,
 user_id BIGINT UNSIGNED NOT NULL,
 created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (guild_id,discord_user_id),
 UNIQUE KEY idx_discord_staff_account (guild_id,user_id),
 FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS discord_reply_forms (
 nonce_hash CHAR(64) PRIMARY KEY,
 guild_id VARCHAR(20) NOT NULL,
 channel_id VARCHAR(20) NOT NULL,
 discord_user_id VARCHAR(20) NOT NULL,
 staff_id BIGINT UNSIGNED NOT NULL,
 ticket_id BIGINT UNSIGNED NOT NULL,
 expires_at DATETIME NOT NULL,
 used_at DATETIME NULL,
 submission_id VARCHAR(20) NULL UNIQUE,
 message_id BIGINT UNSIGNED NULL,
 INDEX idx_discord_form_expiry(expires_at),
 FOREIGN KEY (staff_id) REFERENCES users(id) ON DELETE CASCADE,
 FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
 FOREIGN KEY (message_id) REFERENCES ticket_messages(id) ON DELETE SET NULL
);
