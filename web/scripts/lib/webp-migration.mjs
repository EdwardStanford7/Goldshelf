import { randomUUID } from "node:crypto";

export function convertibleImageType(input) {
    const png = input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    // Converting an APNG through canvas would discard its animation.
    if (png) return input.includes(Buffer.from("acTL")) ? null : "image/png";
    return input[0] === 255 && input[1] === 216 && input[2] === 255 ? "image/jpeg" : null;
}

export async function imageOwners(db, key) {
    return (await db.prepare(`SELECT refs.user_id, COALESCE(versions.revision, 0) AS revision FROM (
      SELECT user_id FROM entries WHERE image_key = ?
      UNION SELECT user_id FROM entry_queue WHERE image_key = ?
      UNION SELECT id AS user_id FROM "user" WHERE image = ?
    ) refs LEFT JOIN user_data_versions versions ON versions.user_id = refs.user_id`)
        .bind(key, key, key).all()).results;
}

/** Image-only changes preserve active sessions. References, cache revisions, and
 * latest valid Undo move together; concurrent writes still reject the batch. */
export function imageMigrationStatements(db, oldKey, newKey, owners, timestamp) {
    const json = JSON.stringify(owners);
    const guard = `webp:${randomUUID()}:`;
    const ownerIds = "SELECT json_extract(value, '$.user_id') FROM json_each(?)";
    return [
        db.prepare(`INSERT INTO mutation_guards
          SELECT ? || json_extract(value, '$.user_id'), json_extract(value, '$.user_id'),
            COALESCE((SELECT revision FROM user_data_versions WHERE user_id = json_extract(value, '$.user_id')), 0)
              = json_extract(value, '$.revision')
            AND EXISTS(SELECT 1 FROM "user" WHERE id = json_extract(value, '$.user_id'))
          FROM json_each(?)`).bind(guard, json),
        db.prepare(`UPDATE entries SET image_key = ? WHERE image_key = ? AND user_id IN (${ownerIds})`)
            .bind(newKey, oldKey, json),
        db.prepare(`UPDATE entry_queue SET image_key = ? WHERE image_key = ? AND user_id IN (${ownerIds})`)
            .bind(newKey, oldKey, json),
        db.prepare(`UPDATE "user" SET image = ? WHERE image = ? AND id IN (${ownerIds})`)
            .bind(newKey, oldKey, json),
        db.prepare(`INSERT INTO user_data_versions(user_id, revision)
          SELECT json_extract(value, '$.user_id'), json_extract(value, '$.revision') + 1 FROM json_each(?) WHERE 1
          ON CONFLICT(user_id) DO UPDATE SET revision = excluded.revision`).bind(json),
        // Generic session UPDATE triggers regenerate matchup tokens. Temporarily
        // suffix and restore each token inside this atomic batch so image-only
        // Undo maintenance cannot invalidate a choice already on screen.
        ...["ranking_sessions", "repair_sessions"].flatMap((table) => [db.prepare(`UPDATE ${table}
          SET matchup_version = matchup_version || ?, undo_revision = undo_revision + 1,
            undo_state = json_set(CASE WHEN json_extract(undo_state, '$.queuedEntry.imageKey') = ?
              THEN json_set(undo_state, '$.queuedEntry.imageKey', ?) ELSE undo_state END,
              '$.expectedRevision', undo_revision + 1)
          WHERE user_id IN (${ownerIds}) AND json_valid(undo_state)
            AND undo_revision = (SELECT revision - 1 FROM user_data_versions WHERE user_id = ${table}.user_id)`)
            .bind(guard, oldKey, newKey, json),
        db.prepare(`UPDATE ${table} SET matchup_version = substr(matchup_version, 1, length(matchup_version) - length(?))
          WHERE user_id IN (${ownerIds}) AND substr(matchup_version, -length(?)) = ?`)
            .bind(guard, json, guard, guard)]),
        db.prepare("UPDATE image_assets SET unreferenced_at = NULL, last_referenced_at = ? WHERE object_key = ?").bind(timestamp, newKey),
        db.prepare(`UPDATE image_assets SET unreferenced_at = COALESCE(unreferenced_at, ?)
          WHERE object_key = ? AND NOT EXISTS(SELECT 1 FROM entries WHERE image_key = ?)
            AND NOT EXISTS(SELECT 1 FROM entry_queue WHERE image_key = ?)
            AND NOT EXISTS(SELECT 1 FROM "user" WHERE image = ?)`)
            .bind(timestamp, oldKey, oldKey, oldKey, oldKey),
        db.prepare("DELETE FROM mutation_guards WHERE id IN (SELECT ? || json_extract(value, '$.user_id') FROM json_each(?))").bind(guard, json)
    ];
}
