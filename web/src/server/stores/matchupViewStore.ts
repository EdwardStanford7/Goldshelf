import { rankingDisplayPhase } from "@/lib/ranking";
import { normalizeOperationKind, parseRankingOperationState } from "@/server/engine/rankingState";
import type { SessionRow } from "@/server/engine/rankingSessions";
import type { BinarySessionView, Entry } from "@/lib/types";
import { first, getDb } from "@/server/lib/db";

// Aliases are internal SQL identifiers, never request input.
export function matchupEntryJson(alias: "subject" | "opponent") {
    return `json_object('id', ${alias}.id, 'categoryId', ${alias}.category_id,
        'name', ${alias}.name, 'rankPosition', ${alias}.rank_position,
        'imageKey', ${alias}.image_key, 'createdAt', ${alias}.created_at)`;
}

export interface MatchupEntriesRow {
    category_name: string;
    subject_json: string;
    opponent_json: string;
}

export function parseMatchupEntries(row: MatchupEntriesRow) {
    return { subject: JSON.parse(row.subject_json) as Entry, opponent: JSON.parse(row.opponent_json) as Entry };
}

/** One indexed statement, with ownership checked for every joined record. */
export async function readMatchupEntries(userId: string, categoryId: string, subjectId: string, opponentId: string) {
    const row = await first<MatchupEntriesRow>(getDb().prepare(`
        SELECT category.name AS category_name,
            ${matchupEntryJson("subject")} AS subject_json,
            ${matchupEntryJson("opponent")} AS opponent_json
        FROM categories category
        JOIN entries subject ON subject.id = ? AND subject.user_id = category.user_id AND subject.status != 'deleted'
        JOIN entries opponent ON opponent.id = ? AND opponent.user_id = category.user_id AND opponent.status != 'deleted'
        WHERE category.id = ? AND category.user_id = ?`)
        .bind(subjectId, opponentId, categoryId, userId));
    return row ? { categoryName: row.category_name, ...parseMatchupEntries(row) } : null;
}

export async function readBinarySessionView(userId: string, sessionId: string): Promise<BinarySessionView | null> {
    // Read the committed version and both entries in a single consistent snapshot.
    const session = await first<SessionRow & MatchupEntriesRow & { has_undo: number }>(getDb().prepare(`
        SELECT session.id, session.category_id, session.source, session.operation_kind,
            session.phase, session.operation_state, session.lower_bound, session.upper_bound,
            session.comparison_count, session.matchup_version,
            session.undo_state IS NOT NULL AS has_undo, category.name AS category_name,
            ${matchupEntryJson("subject")} AS subject_json,
            ${matchupEntryJson("opponent")} AS opponent_json
        FROM ranking_sessions session
        JOIN categories category ON category.id = session.category_id AND category.user_id = session.user_id
        JOIN entries subject ON subject.user_id = session.user_id AND subject.status != 'deleted'
            AND subject.id = CASE WHEN session.phase = 'bubble_repair' AND json_valid(session.operation_state)
                THEN COALESCE(json_extract(session.operation_state, '$.bubbleRepair.currentComparison.entryAId'), session.subject_entry_id)
                ELSE session.subject_entry_id END
        JOIN entries opponent ON opponent.user_id = session.user_id AND opponent.status != 'deleted'
            AND opponent.id = CASE WHEN session.phase = 'bubble_repair' AND json_valid(session.operation_state)
                THEN COALESCE(json_extract(session.operation_state, '$.bubbleRepair.currentComparison.entryBId'), session.pivot_entry_id)
                ELSE session.pivot_entry_id END
        WHERE session.id = ? AND session.user_id = ? AND session.status = 'active' AND session.pivot_entry_id IS NOT NULL`)
        .bind(sessionId, userId));
    if (!session) return null;
    const operationState = parseRankingOperationState(session.operation_state);
    return {
        version: session.matchup_version, id: session.id,
        categoryId: session.category_id, categoryName: session.category_name,
        source: session.source, operationKind: normalizeOperationKind(session.operation_kind),
        phase: rankingDisplayPhase(session.phase, operationState.bubbleRepair?.stage ?? null),
        ...parseMatchupEntries(session),
        lowerBound: session.lower_bound, upperBound: session.upper_bound,
        comparisonCount: session.comparison_count ?? 0, queuedEntryId: operationState.queuedEntryId,
        canUndoLastMatch: Boolean(session.has_undo)
    };
}

