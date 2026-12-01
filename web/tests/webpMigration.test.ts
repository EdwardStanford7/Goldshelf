import { describe, expect, it, vi } from "vitest";
vi.mock("../src/server/lib/db", () => ({
    all: async (s: D1PreparedStatement) => (await s.all()).results,
    first: async (s: D1PreparedStatement) => s.first()
}));
import { withVersionedDb, versionedDb } from "../src/server/lib/versionedDb";
import { saveRankingMatchUndoState, saveRepairMatchUndoState, restoreRankingMatchUndoState, restoreRepairMatchUndoState,
    type RankingUndoSourceRow, type RepairUndoSourceRow } from "../src/server/engine/sessionUndo";
import { sqliteD1 } from "./helpers/sqliteD1";
import { convertibleImageType, imageMigrationStatements, imageOwners } from "../scripts/lib/webp-migration.mjs";

function setup() {
    const f = sqliteD1();
    const oldKey = "legacy/image.png";
    const newKey = `entry-images/sha256/${"a".repeat(64)}`;
    f.sqlite.prepare(`INSERT INTO image_assets(content_hash,object_key,content_type,byte_size,created_at,last_referenced_at,unreferenced_at)
      VALUES('newhash',?,'image/webp',10,1,1,1)`).run(newKey);
    f.sqlite.prepare(`INSERT INTO entries(id,user_id,category_id,name,rank_position,image_key,created_at,updated_at)
      VALUES('entry','user','category','Book',0,?,1,1)`).run(oldKey);
    f.sqlite.prepare(`INSERT INTO entry_queue(id,user_id,category_id,name,image_key,created_at,updated_at)
      VALUES('queue','user','category','Queued book',?,1,1)`).run(oldKey);
    f.sqlite.prepare('UPDATE "user" SET image=? WHERE id=\'user\'').run(oldKey);
    f.sqlite.exec("INSERT INTO user_data_versions VALUES('user',7)");
    f.sqlite.prepare(`INSERT INTO ranking_sessions(id,user_id,category_id,subject_entry_id,source,lower_bound,upper_bound,status,created_at,undo_revision,undo_state)
      VALUES('session','user','category','entry','new_entry',0,1,'completed',1,7,?)`)
        .run(JSON.stringify({ expectedRevision: 7, queuedEntry: { imageKey: oldKey } }));
    return { ...f, oldKey, newKey };
}

describe("WebP reference migration", () => {
    it("leaves animated and already-efficient formats alone", () => {
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        expect(convertibleImageType(png)).toBe("image/png");
        expect(convertibleImageType(Buffer.concat([png, Buffer.from("acTL")]))).toBeNull();
        expect(convertibleImageType(Buffer.from("GIF89a"))).toBeNull();
        expect(convertibleImageType(Buffer.from("RIFF0000WEBP"))).toBeNull();
    });
    it("atomically updates shared references and cache revisions while preserving latest Undo", async () => {
        const f = setup();
        try {
            const owners = await imageOwners(f.db, f.oldKey);
            await f.db.batch(imageMigrationStatements(f.db, f.oldKey, f.newKey, owners, 99));
            expect(f.sqlite.prepare("SELECT image_key FROM entries").get()?.image_key).toBe(f.newKey);
            expect(f.sqlite.prepare("SELECT updated_at FROM entries").get()?.updated_at).toBe(1);
            expect(f.sqlite.prepare("SELECT image_key FROM entry_queue").get()?.image_key).toBe(f.newKey);
            expect(f.sqlite.prepare('SELECT image FROM "user"').get()?.image).toBe(f.newKey);
            const undo = f.sqlite.prepare("SELECT undo_state, undo_revision FROM ranking_sessions").get()!;
            expect(undo.undo_revision).toBe(8);
            expect(JSON.parse(String(undo.undo_state))).toEqual({ expectedRevision: 8, queuedEntry: { imageKey: f.newKey } });
            expect(f.sqlite.prepare("SELECT revision FROM user_data_versions").get()?.revision).toBe(8);
            expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM mutation_guards").get()?.n).toBe(0);
            expect(await imageOwners(f.db, f.oldKey)).toHaveLength(0);
        } finally { f.sqlite.close(); }
    });
    it.each(["ranking", "repair"] as const)("preserves an active %s session and its working Undo", async (kind) => {
        const f = setup();
        try {
            if (kind === "ranking") {
                f.sqlite.prepare("UPDATE ranking_sessions SET status='active', operation_state=? WHERE id='session'")
                    .run(JSON.stringify({ kind: "ranking_operation_state", comparisons: [], bubbleRepair: null, queuedEntryId: "queue" }));
            } else {
                f.sqlite.exec(`INSERT INTO repair_sessions(id,user_id,scope,scope_category_id,active_category_id,
                  entry_a_id,entry_b_id,status,created_at,updated_at)
                  VALUES('session','user','category','category','category','entry','entry','active',1,1)`);
            }
            f.sqlite.prepare("INSERT INTO active_user_operations VALUES('user',?,'session',1)").run(kind);
            const table = kind === "ranking" ? "ranking_sessions" : "repair_sessions";
            // Save a genuine application Undo, then simulate a committed choice.
            await withVersionedDb(f.db, "user", async () => {
                const db = versionedDb(f.db);
                const statement = db.prepare(`SELECT * FROM ${table} WHERE id='session'`);
                if (kind === "ranking") await saveRankingMatchUndoState(db, "user", (await statement.first<RankingUndoSourceRow>())!);
                else await saveRepairMatchUndoState(db, "user", (await statement.first<RepairUndoSourceRow>())!);
                await db.batch([
                    db.prepare("UPDATE entries SET rank_position=1 WHERE id='entry'"),
                    db.prepare(`UPDATE ${table} SET comparison_count=1 WHERE id='session'`),
                    ...(kind === "ranking" ? [db.prepare("DELETE FROM entry_queue WHERE id='queue'")] : [])
                ]);
            });
            const before = f.sqlite.prepare(`SELECT * FROM ${table} WHERE id='session'`).get()!;
            const lock = f.sqlite.prepare("SELECT * FROM active_user_operations").get();
            await f.db.batch(imageMigrationStatements(f.db, f.oldKey, f.newKey, await imageOwners(f.db, f.oldKey), 99));
            const after = f.sqlite.prepare(`SELECT * FROM ${table} WHERE id='session'`).get()!;
            expect(after).toEqual({ ...before, undo_revision: 9, undo_state: after.undo_state });
            const undo = JSON.parse(String(after.undo_state));
            expect(undo.expectedRevision).toBe(9);
            if (kind === "ranking") expect(undo.queuedEntry.imageKey).toBe(f.newKey);
            expect(f.sqlite.prepare("SELECT * FROM active_user_operations").get()).toEqual(lock);
            expect(f.sqlite.prepare("SELECT rank_position FROM entries WHERE id='entry'").get()?.rank_position).toBe(1);
            // Run the application's actual Undo path against the migrated revision.
            await withVersionedDb(f.db, "user", async () => {
                const db = versionedDb(f.db);
                if (kind === "ranking") await restoreRankingMatchUndoState(db, "user", String(after.undo_state));
                else await restoreRepairMatchUndoState(db, "user", String(after.undo_state));
            });
            expect(f.sqlite.prepare("SELECT rank_position,image_key FROM entries WHERE id='entry'").get())
                .toEqual({ rank_position: 0, image_key: f.newKey });
            if (kind === "ranking") expect(f.sqlite.prepare("SELECT image_key FROM entry_queue WHERE id='queue'").get()?.image_key).toBe(f.newKey);
            expect(f.sqlite.prepare(`SELECT status,comparison_count,undo_state FROM ${table} WHERE id='session'`).get())
                .toEqual({ status: "active", comparison_count: 0, undo_state: null });
            expect(f.sqlite.prepare("SELECT * FROM active_user_operations").get()).toEqual(lock);
        } finally { f.sqlite.close(); }
    });
    it("rolls back when a concurrent edit changes the revision", async () => {
        const f = setup();
        try {
            const owners = await imageOwners(f.db, f.oldKey);
            f.sqlite.exec("UPDATE user_data_versions SET revision=8");
            await expect(f.db.batch(imageMigrationStatements(f.db, f.oldKey, f.newKey, owners, 99))).rejects.toThrow("stale_mutation");
            expect(f.sqlite.prepare("SELECT image_key FROM entries").get()?.image_key).toBe(f.oldKey);
            expect(f.sqlite.prepare("SELECT undo_revision FROM ranking_sessions").get()?.undo_revision).toBe(7);
        } finally { f.sqlite.close(); }
    });
});
