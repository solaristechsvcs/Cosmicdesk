/** Upgrade the existing outbox without removing queued/delivered alerts. Safe to resume. */
export async function up(db) {
  const [columns] = await db.execute(
    "SELECT COLUMN_NAME,DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='discord_notifications' AND COLUMN_NAME IN ('event_type','event_data')",
  );
  const existing = new Map(
    columns.map((column) => [column.COLUMN_NAME, column.DATA_TYPE]),
  );
  if (!existing.has("event_type"))
    await db.query(
      "ALTER TABLE discord_notifications ADD COLUMN event_type VARCHAR(32) NOT NULL DEFAULT 'created'",
    );
  else if (existing.get("event_type") !== "varchar")
    throw new Error("Unexpected Discord event_type column; migration stopped.");
  if (!existing.has("event_data"))
    await db.query(
      "ALTER TABLE discord_notifications ADD COLUMN event_data JSON NULL",
    );
  else if (existing.get("event_data") !== "json")
    throw new Error("Unexpected Discord event_data column; migration stopped.");
  const [index] = await db.execute(
    "SELECT COLUMN_NAME,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='discord_notifications' AND INDEX_NAME='idx_discord_ticket' ORDER BY SEQ_IN_INDEX",
  );
  if (!index.length)
    await db.query(
      "CREATE INDEX idx_discord_ticket ON discord_notifications(ticket_id)",
    );
  else if (
    index.length !== 1 ||
    index[0].COLUMN_NAME !== "ticket_id" ||
    Number(index[0].NON_UNIQUE) !== 1
  )
    throw new Error("Unexpected idx_discord_ticket index; migration stopped.");
  // Establish FK support above before removing the original one-alert-per-ticket limit.
  const [unique] = await db.execute(
    "SELECT INDEX_NAME,COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='discord_notifications' AND NON_UNIQUE=0 AND INDEX_NAME!='PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX",
  );
  const indexes = new Map();
  for (const row of unique)
    indexes.set(row.INDEX_NAME, [
      ...(indexes.get(row.INDEX_NAME) || []),
      row.COLUMN_NAME,
    ]);
  for (const [name, cols] of indexes)
    if (cols.length === 1 && cols[0] === "ticket_id")
      await db.query(
        "ALTER TABLE discord_notifications DROP INDEX `" +
          name.replaceAll("`", "``") +
          "`",
      );
}
