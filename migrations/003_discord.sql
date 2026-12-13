CREATE TABLE IF NOT EXISTS discord_notifications (
 id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 ticket_id BIGINT UNSIGNED NOT NULL UNIQUE,
 attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
 next_attempt_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 leased_until DATETIME NULL,
 delivered_at DATETIME NULL,
 failed BOOLEAN NOT NULL DEFAULT FALSE,
 last_error VARCHAR(200) NULL,
 created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
 INDEX idx_discord_due (failed,delivered_at,next_attempt_at,leased_until),
 FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);
INSERT IGNORE INTO settings(setting_key,setting_value) VALUES
 ('discord_enabled','0'),('discord_webhook_url',''),('discord_public_url','');
