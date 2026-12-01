import { createServerFn } from "@tanstack/react-start";
import { followRequestStatement } from "./stores/followStore";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { canViewProfile, deriveFollowRelationState } from "@/lib/follows";
import { BULK_OPERATION_CHUNK_SIZE } from "@/lib/operationLimits";
import { orderEntries } from "@/lib/ranking";
import type {
    ActivityVisibility, CategoryVisibility,
    CategoryWithEntries,
    CurrentUserProfile,
    Entry,
    FollowProfileSummary,
    FollowRelationState,
    FollowSearchResult,
    FollowStatus,
    ProfileSettingsData,
    ProfileCopyTargetCategory,
    PublicProfileData
} from "@/lib/types";
import { all, assertOwned, first, getDb, newId, now } from "@/server/lib/db";
import {
    MAX_CATEGORY_NAME_LENGTH,
    MAX_PROFILE_SEARCH_LENGTH,
    isWithinTextLimit,
    normalizeOptionalSearch,
    normalizeRequiredText
} from "@/server/lib/validation";
import { auth, requestHasSessionCookie } from "@/server/lib/auth";
import { releaseImageReferences } from "@/server/lib/imageAssets";
import { authMiddleware } from "@/server/middleware/auth";
import { type CategoryRow, getOwnedCategory } from "./stores/categoryStore";
import {
    MIN_PROFILE_SLUG_LENGTH,
    ensureUserProfile,
    getProfileByUserId,
    getProfileBySlug,
    mapCurrentUserProfile,
    slugifyProfileInput
} from "./stores/profileStore";
import { type EntryRow, mapEntry } from "./stores/entryStore";
import { getQueueSettings } from "./stores/queueStore";
import { readSharedShelf } from "./stores/sharedShelfStore";
import type { ViewerSummary } from "./viewer";

const MAX_USER_NAME_LENGTH = 80;



interface ProfileSettingsCategoryRow {
    id: string;
    name: string;
    sort_order: number;
    entry_count: number;
    is_public: number;
    visibility: CategoryVisibility;
}

interface FollowProfileRow {
    user_id: string;
    name: string;
    image: string | null;
    slug: string;
    is_public: number;
    public_category_count: number;
    relation_state: FollowRelationState;
    created_at: number;
    accepted_at: number | null;
}

interface FollowSearchRow {
    user_id: string;
    name: string;
    image: string | null;
    slug: string;
    is_public: number;
    public_category_count: number;
    outgoing_status: FollowStatus | null;
    outgoing_created_at: number | null;
    outgoing_accepted_at: number | null;
    incoming_status: FollowStatus | null;
    incoming_created_at: number | null;
    incoming_accepted_at: number | null;
}

interface CopyableCategoryRow {
    id: string;
    user_id: string;
    name: string;
    profile_is_public: number;
    owner_name: string;
    visibility: CategoryVisibility;
}

type PublicProfileViewerUser = { id: string; role?: string | string[] | null };

type CopyPublicCategoryInput =
    | { sourceCategoryId: string; mode: "new"; categoryName: string; sourceEntryIds: string[] }
    | { sourceCategoryId: string; mode: "merge"; targetCategoryId: string; sourceEntryIds: string[] };

export const updateUserProfile = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { name: string; slug?: string; isPublic?: boolean; activityVisibility?: ActivityVisibility }) => data)
    .handler(async ({ context, data: input }) => {
        const userId = context.user.id;
        const profile = await ensureUserProfile(userId);
        const cleanName = input.name.trim();
        if (!cleanName) {
            throw new Error("Username is required");
        }

        if (cleanName.length > MAX_USER_NAME_LENGTH) {
            throw new Error(`Username must be ${MAX_USER_NAME_LENGTH} characters or fewer`);
        }

        const nextSlug = input.slug === undefined
            ? profile.slug
            : normalizeProfileSlug(input.slug);
        if (nextSlug !== profile.slug) {
            await assertProfileSlugAvailable(userId, nextSlug);
        }

        const nextIsPublic = input.isPublic === undefined ? Boolean(profile.is_public) : input.isPublic;
        const nextActivityVisibility = normalizeActivityVisibility(
            input.activityVisibility ?? profile.activity_visibility
        );
        const updatedAt = now();
        const db = getDb();
        const privacyChangedToPrivate = Boolean(profile.is_public) && !nextIsPublic;
        await db.batch([
            db
                .prepare(
                    `UPDATE "user"
           SET name = ?, updatedAt = ?
           WHERE id = ?`
                )
                .bind(cleanName, updatedAt, userId),
            db
                .prepare(
                    `UPDATE user_profiles
           SET slug = ?, is_public = ?, activity_visibility = ?, updated_at = ?
           WHERE user_id = ?`
                )
                .bind(nextSlug, nextIsPublic ? 1 : 0, nextActivityVisibility, updatedAt, userId),
            ...(privacyChangedToPrivate ? [
                db.prepare(`DELETE FROM user_follows WHERE followed_user_id = ? AND status = 'accepted'`).bind(userId)
            ] : [])
        ]);

        return {
            name: cleanName,
            profileSlug: nextSlug,
            profileIsPublic: nextIsPublic,
            activityVisibility: nextActivityVisibility
        };
    });

export const loadProfileSettings = createServerFn({ method: "GET" })
    .middleware([authMiddleware])
    .handler(({ context }) => loadProfileSettingsForUser(context.user.id));

export const loadProfilePage = createServerFn({ method: "GET" })
    .middleware([authMiddleware])
    .handler(async ({ context }) => ({ session: context.session,
        settings: await loadProfileSettingsForUser(context.user.id) }));

async function loadProfileSettingsForUser(userId: string): Promise<ProfileSettingsData> {
    const profile = await ensureUserProfile(userId);
    const [categories, queueSettings, following, followers, incomingFollowRequests, outgoingFollowRequests, blockedProfiles] = await Promise.all([
        all<ProfileSettingsCategoryRow>(
            getDb()
                .prepare(
                `SELECT categories.id, categories.name, categories.sort_order,
                categories.is_public, categories.visibility, categories.active_entry_count AS entry_count
         FROM categories
         WHERE categories.user_id = ?
         ORDER BY categories.sort_order ASC, categories.name ASC`
                )
                .bind(userId)
        ),
        getQueueSettings(userId),
        listFollowProfiles(userId, "following"),
        listFollowProfiles(userId, "followers"),
        listFollowProfiles(userId, "incoming_requests"),
        listFollowProfiles(userId, "outgoing_requests"),
        listBlockedProfiles(userId)
    ]);

    return {
        user: {
            id: profile.user_id,
            name: profile.name,
            imageKey: profile.image,
            slug: profile.slug,
            isPublic: Boolean(profile.is_public),
            activityVisibility: profile.activity_visibility
        },
        categories: categories.map((category) => ({
            id: category.id,
            name: category.name,
            sortOrder: category.sort_order,
            entryCount: category.entry_count,
            isPublic: category.visibility !== "private"
            , visibility: category.visibility
        })),
        queueSettings,
        following,
        followers,
        incomingFollowRequests,
        outgoingFollowRequests,
        blockedProfiles
    };
}

export const searchProfiles = createServerFn({ method: "GET" })
    .middleware([authMiddleware])
    .validator((data: { query: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const cleanQuery = normalizeOptionalSearch(data.query, MAX_PROFILE_SEARCH_LENGTH).toLowerCase();
        if (cleanQuery.length < 2) {
            return [];
        }

        const searchTerms = cleanQuery
            .replace(/[^a-z0-9]+/g, " ")
            .split(" ")
            .filter(Boolean);
        if (searchTerms.length === 0) {
            return [];
        }
        const searchExpression = searchTerms.map((term) => `\"${term.replace(/\"/g, "")}\"*`).join(" AND ");
        const rows = await all<FollowSearchRow>(
            getDb()
                .prepare(
                    `SELECT "user".id AS user_id, "user".name, "user".image,
                    user_profiles.slug, user_profiles.is_public,
                    COUNT(categories.id) AS public_category_count,
                    outgoing.status AS outgoing_status,
                    outgoing.created_at AS outgoing_created_at,
                    outgoing.accepted_at AS outgoing_accepted_at,
                    incoming.status AS incoming_status,
                    incoming.created_at AS incoming_created_at,
                    incoming.accepted_at AS incoming_accepted_at
             FROM user_profiles
             INNER JOIN "user" ON "user".id = user_profiles.user_id
             INNER JOIN profile_search ON profile_search.user_id = user_profiles.user_id
             LEFT JOIN categories ON categories.user_id = user_profiles.user_id
               AND categories.visibility = 'public' AND user_profiles.is_public = 1
             LEFT JOIN user_follows outgoing
               ON outgoing.follower_user_id = ?
              AND outgoing.followed_user_id = user_profiles.user_id
             LEFT JOIN user_follows incoming
               ON incoming.follower_user_id = user_profiles.user_id
              AND incoming.followed_user_id = ?
             WHERE user_profiles.user_id != ?
               AND NOT EXISTS (
                 SELECT 1
                 FROM user_blocks blocks
                 WHERE (blocks.blocker_user_id = ? AND blocks.blocked_user_id = user_profiles.user_id)
                    OR (blocks.blocker_user_id = user_profiles.user_id AND blocks.blocked_user_id = ?)
               )
               AND profile_search MATCH ?
             GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
               user_profiles.is_public, outgoing.status, outgoing.created_at,
               outgoing.accepted_at, incoming.status, incoming.created_at,
               incoming.accepted_at
             ORDER BY
               CASE
                 WHEN lower(user_profiles.slug) = ? THEN 0
                 WHEN lower(user_profiles.slug) LIKE ? THEN 1
                 ELSE 2
               END,
               lower("user".name) ASC,
               user_profiles.slug ASC
             LIMIT 12`
                )
                .bind(userId, userId, userId, userId, userId, searchExpression, cleanQuery, `${cleanQuery}%`)
        );

        return rows.map((row): FollowSearchResult => {
            const profile = mapFollowSearchRow(row);
            return {
                ...profile,
                // Discovery reveals identity, not private content or images.
                imageKey: canViewProfile(profile.isPublic, false, profile.relationState) ? profile.imageKey : null
            };
        });
    });

export const requestFollowByProfileSlug = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { profileSlugOrUrl: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { profileSlugOrUrl } = data;
        const slug = parseProfileSlugInput(profileSlugOrUrl);
        const profile = await getProfileBySlug(slug);
        if (!profile) {
            throw new Error("Profile not found");
        }

        return followProfileForUser(userId, profile.user_id);
    });

export const followProfile = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { profileUserId: string }) => data)
    .handler(async ({ context, data }) => followProfileForUser(context.user.id, data.profileUserId));

async function followProfileForUser(userId: string, profileUserId: string) {
    if (userId === profileUserId) {
        throw new Error("You cannot follow yourself");
    }

    await ensureUserProfile(userId);
    const profile = await getProfileByUserId(profileUserId);
    assertOwned(profile, "Profile");

    const blockRelation = await getBlockRelation(userId, profileUserId);
    if (blockRelation.viewerBlockedTarget) {
        throw new Error("Unblock this profile before following");
    }
    if (blockRelation.targetBlockedViewer) {
        throw new Error("This profile is not available");
    }

    const existing = await getFollowRelationRows(userId, profileUserId);
    if (existing.outgoingStatus === "accepted") {
        return {
            profileUserId,
            relationState: deriveFollowRelationState(existing.outgoingStatus, existing.incomingStatus)
        };
    }
    if (existing.outgoingStatus === "pending") {
        if (profile.is_public) {
            const acceptedAt = now();
            await getDb()
                .prepare(
                    `UPDATE user_follows
             SET status = 'accepted', accepted_at = ?
             WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'pending'
               AND EXISTS (SELECT 1 FROM user_profiles p WHERE p.user_id = user_follows.followed_user_id AND p.is_public = 1)
               AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE
                 (b.blocker_user_id = user_follows.follower_user_id AND b.blocked_user_id = user_follows.followed_user_id) OR
                 (b.blocker_user_id = user_follows.followed_user_id AND b.blocked_user_id = user_follows.follower_user_id))`
                )
                .bind(acceptedAt, userId, profileUserId)
                .run();
            const nextRelation = await getFollowRelationState(userId, profileUserId);
            return { profileUserId, relationState: nextRelation };
        }

        return {
            profileUserId,
            relationState: deriveFollowRelationState(existing.outgoingStatus, existing.incomingStatus)
        };
    }

    const createdAt = now();
    await followRequestStatement(getDb(), userId, profileUserId, createdAt).run();

    const nextRelation = await getFollowRelationState(userId, profileUserId);
    return { profileUserId, relationState: nextRelation };
}

export const approveFollowRequest = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { followerUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { followerUserId } = data;
        if (userId === followerUserId) {
            throw new Error("You cannot follow yourself");
        }

        const request = await first<{ follower_user_id: string }>(
            getDb()
                .prepare(
                    `SELECT follower_user_id
             FROM user_follows
             WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'pending'`
                )
                .bind(followerUserId, userId)
        );
        if (!request) {
            throw new Error("Follow request not found");
        }

        const blockRelation = await getBlockRelation(userId, followerUserId);
        if (blockRelation.viewerBlockedTarget || blockRelation.targetBlockedViewer) {
            throw new Error("This follow request is no longer available");
        }

        const acceptedAt = now();
        await getDb()
            .prepare(
                `UPDATE user_follows
           SET status = 'accepted', accepted_at = ?
           WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'pending'
             AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE
               (b.blocker_user_id = user_follows.follower_user_id AND b.blocked_user_id = user_follows.followed_user_id) OR
               (b.blocker_user_id = user_follows.followed_user_id AND b.blocked_user_id = user_follows.follower_user_id))`
            )
            .bind(acceptedAt, followerUserId, userId)
            .run();

        const nextRelation = await getFollowRelationState(userId, followerUserId);
        return { followerUserId, relationState: nextRelation };
    });

export const declineFollowRequest = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { followerUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { followerUserId } = data;
        await getDb()
            .prepare(
                `DELETE FROM user_follows
           WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'pending'`
            )
            .bind(followerUserId, userId)
            .run();

        return { followerUserId };
    });

export const cancelFollowRequest = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { followedUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { followedUserId } = data;
        await getDb()
            .prepare(
                `DELETE FROM user_follows
           WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'pending'`
            )
            .bind(userId, followedUserId)
            .run();

        return { followedUserId };
    });

export const removeFollow = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { followedUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { followedUserId } = data;
        await getDb()
            .prepare(
                `DELETE FROM user_follows
           WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'accepted'`
            )
            .bind(userId, followedUserId)
            .run();

        return { followedUserId };
    });

/** Revokes a follower's access without blocking either account. */
export const removeFollower = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { followerUserId: string }) => data)
    .handler(async ({ context, data }) => {
        await getDb()
            .prepare(`DELETE FROM user_follows WHERE follower_user_id = ? AND followed_user_id = ? AND status = 'accepted'`)
            .bind(data.followerUserId, context.user.id)
            .run();
        return { followerUserId: data.followerUserId };
    });

export const blockProfile = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { profileUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { profileUserId } = data;
        if (userId === profileUserId) {
            throw new Error("You cannot block yourself");
        }

        const profile = await getProfileByUserId(profileUserId);
        assertOwned(profile, "Profile");

        const db = getDb();
        await db.batch([
            db
                .prepare(
                    `INSERT OR IGNORE INTO user_blocks (blocker_user_id, blocked_user_id, created_at)
             VALUES (?, ?, ?)`
                )
                .bind(userId, profileUserId, now()),
            db
                .prepare(
                    `DELETE FROM user_follows
             WHERE (follower_user_id = ? AND followed_user_id = ?)
                OR (follower_user_id = ? AND followed_user_id = ?)`
                )
                .bind(userId, profileUserId, profileUserId, userId)
        ]);

        return { profileUserId };
    });

export const unblockProfile = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: { profileUserId: string }) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const { profileUserId } = data;
        await getDb()
            .prepare(
                `DELETE FROM user_blocks
           WHERE blocker_user_id = ? AND blocked_user_id = ?`
            )
            .bind(userId, profileUserId)
            .run();

        return { profileUserId };
    });

export const loadPublicProfile = createServerFn({ method: "GET" })
    .validator((data: { profileSlug: string }) => data)
    .handler(({ data }) => loadPublicProfileFromCurrentRequest(data.profileSlug));

export const loadPublicProfilePage = createServerFn({ method: "GET" })
    .validator((data: { profileSlug: string }) => data)
    .handler(async ({ data }) => {
        const headers = getRequestHeaders();
        const session = requestHasSessionCookie(headers) ? await auth.api.getSession({ headers }) : null;
        const profileData = await loadPublicProfileForViewer(data.profileSlug, session?.user ?? null);
        let viewer: ViewerSummary = { signedIn: false };
        if (session?.user) {
            const slug = profileData?.profile.isSelf ? profileData.profile.slug
                : (await ensureUserProfile(session.user.id)).slug;
            viewer = { signedIn: true, name: session.user.name, slug, imageKey: session.user.image ?? null };
        }
        return { data: profileData, viewer };
    });

export const loadPublicCategoryEntries = createServerFn({ method: "GET" })
    .validator((data: { profileSlug: string; categoryId: string }) => data)
    .handler(async ({ data }) => {
        const headers = getRequestHeaders();
        const session = requestHasSessionCookie(headers) ? await auth.api.getSession({ headers }) : null;
        const category = await readSharedShelf(getDb(), parseProfileSlugInput(data.profileSlug), data.categoryId, session?.user.id);
        if (!category) throw new Error("This shelf is no longer available.");
        return category;
    });

async function loadPublicProfileFromCurrentRequest(
    profileSlug: string,
    _options: Record<string, never> = {}
) {
    const headers = getRequestHeaders();
    const session = requestHasSessionCookie(headers)
        ? await auth.api.getSession({ headers })
        : null;
    return loadPublicProfileForViewer(profileSlug, session?.user ?? null);
}

async function loadPublicProfileForViewer(
    profileSlug: string,
    viewerUser: PublicProfileViewerUser | null | undefined,
    _options: Record<string, never> = {}
): Promise<PublicProfileData | null> {
    const viewerUserId = viewerUser?.id ?? null;
    const slug = parseProfileSlugInput(profileSlug);
    const profile = await getProfileBySlug(slug);
    if (!profile) {
        return null;
    }

    const isSelf = viewerUserId === profile.user_id;
    const relationState = viewerUserId
        ? await getFollowRelationState(viewerUserId, profile.user_id)
        : "none";
    if (!isSelf && viewerUserId) {
        const blockRelation = await getBlockRelation(viewerUserId, profile.user_id);
        if (blockRelation.viewerBlockedTarget || blockRelation.targetBlockedViewer) {
            return null;
        }
    }
    if (!canViewProfile(Boolean(profile.is_public), isSelf, relationState)) {
        return null;
    }

    const [categories, viewerCategories, followCounts] = await Promise.all([
        loadPublicCategories(profile.user_id, { isSelf, isFollower: relationState === "following" || relationState === "mutual",
            profileSlug: profile.slug, viewerId: viewerUserId ?? "" }),
        viewerUserId ? listCopyTargetCategories(viewerUserId) : Promise.resolve([]),
        getFollowCounts(profile.user_id)
    ]);

    return {
        profile: {
            userId: profile.user_id,
            name: profile.name,
            imageKey: profile.image,
            slug: profile.slug,
            isPublic: Boolean(profile.is_public),
            isSelf,
            relationState,
            followerCount: followCounts.followerCount,
            followingCount: followCounts.followingCount
        },
        categories,
        viewer: {
            isSignedIn: Boolean(viewerUserId),
            isSelf,
            relationState,
            categories: viewerCategories
        }
    };
}

export const copyPublicCategoryToQueue = createServerFn({ method: "POST" })
    .middleware([authMiddleware])
    .validator((data: CopyPublicCategoryInput) => data)
    .handler(async ({ context, data }) => {
        const userId = context.user.id;
        const sourceCategoryId = data.sourceCategoryId.trim();
        if (!sourceCategoryId) {
            throw new Error("Shared category is required");
        }

        const sourceCategory = await first<CopyableCategoryRow>(
            getDb()
                .prepare(
                    `SELECT categories.id, categories.user_id, categories.name,
                    user_profiles.is_public AS profile_is_public, categories.visibility,
                    "user".name AS owner_name
             FROM categories
             INNER JOIN user_profiles ON user_profiles.user_id = categories.user_id
             INNER JOIN "user" ON "user".id = categories.user_id
             WHERE categories.id = ? AND categories.visibility != 'private'`
                )
                .bind(sourceCategoryId)
        );
        assertOwned(sourceCategory, "Shared category");

        if (sourceCategory.user_id === userId) {
            throw new Error("You already own this category");
        }

        const blockRelation = await getBlockRelation(userId, sourceCategory.user_id);
        const relationState = await getFollowRelationState(userId, sourceCategory.user_id);
        if (
            blockRelation.viewerBlockedTarget ||
            blockRelation.targetBlockedViewer ||
            !canViewProfile(Boolean(sourceCategory.profile_is_public), false, relationState) ||
            (sourceCategory.visibility === "followers" && relationState !== "following" && relationState !== "mutual")
        ) {
            throw new Error("Shared category not found");
        }

        const entries = await all<EntryRow>(
            getDb()
                .prepare(
                    `SELECT id, category_id, name, rank_position, image_key, created_at
             FROM entries
             WHERE user_id = ? AND category_id = ? AND status = 'active'
             ORDER BY rank_position ASC, name ASC`
                )
                .bind(sourceCategory.user_id, sourceCategory.id)
        );
        const orderedEntries = orderEntries(entries.map(mapEntry));
        const createdAt = now();
        const db = getDb();
        let targetCategoryId: string;
        let targetCategoryName: string;
        let categoryInsertStatement: D1PreparedStatement | null = null;
        let entriesToQueue = selectedOrderedEntries(orderedEntries, data.sourceEntryIds);
        let skippedCount = 0;

        if (data.mode === "new") {
            const cleanName = normalizeRequiredText(data.categoryName, "Category name", MAX_CATEGORY_NAME_LENGTH);

            await assertCategoryNameAvailable(userId, cleanName);
            targetCategoryId = newId("cat");
            targetCategoryName = cleanName;

            const maxSort = await first<{ max_sort: number | null }>(
                db
                    .prepare(`SELECT MAX(sort_order) AS max_sort FROM categories WHERE user_id = ?`)
                    .bind(userId)
            );
            categoryInsertStatement = db
                .prepare(
                    `INSERT INTO categories (id, user_id, name, sort_order, created_at, updated_at, is_public, visibility)
             VALUES (?, ?, ?, ?, ?, ?, 0, 'private')`
                )
                .bind(
                    targetCategoryId,
                    userId,
                    targetCategoryName,
                    (maxSort?.max_sort ?? -1) + 1,
                    createdAt,
                    createdAt
                );
        } else if (data.mode === "merge") {
            const targetCategory = await getOwnedCategory(userId, data.targetCategoryId);
            assertOwned(targetCategory, "Target category");
            targetCategoryId = targetCategory.id;
            targetCategoryName = targetCategory.name;

            const existingRows = await all<{ name: string }>(
                db
                    .prepare(
                        `SELECT name
                 FROM entries
                 WHERE user_id = ? AND category_id = ? AND status != 'deleted'
                 UNION
                 SELECT name
                 FROM entry_queue
                 WHERE user_id = ? AND category_id = ? AND status = 'queued'`
                    )
                    .bind(userId, targetCategoryId, userId, targetCategoryId)
            );
            const unavailableNames = new Set(existingRows.map((row) => row.name));
            entriesToQueue = entriesToQueue.filter((entry) => {
                if (unavailableNames.has(entry.name)) {
                    skippedCount += 1;
                    return false;
                }

                unavailableNames.add(entry.name);
                return true;
            });
        } else {
            throw new Error("Copy mode is required");
        }

        const queuedEntries = prepareQueuedPublicCategoryEntries(
            entriesToQueue.map((entry, index) => ({
                entry,
                queueId: newId("queue"),
                createdAt: createdAt + index
            }))
        );

        const statements: D1PreparedStatement[] = [
            ...(categoryInsertStatement ? [categoryInsertStatement] : []),
            db.prepare(`INSERT INTO entry_queue (id, user_id, category_id, name, image_key, status, created_at, updated_at)
              SELECT json_extract(value, '$.id'), ?, ?, json_extract(value, '$.name'),
                json_extract(value, '$.imageKey'), 'queued', json_extract(value, '$.createdAt'), json_extract(value, '$.createdAt')
              FROM json_each(?)`).bind(userId, targetCategoryId, JSON.stringify(queuedEntries))
        ];

        try {
            await db.batch(statements);
        } catch (error) {
            await releaseImageReferences(queuedEntries.map((entry) => entry.imageKey));
            throw error;
        }

        return {
            categoryId: targetCategoryId,
            categoryName: targetCategoryName,
            copiedCount: queuedEntries.length,
            mode: data.mode,
            ownerName: sourceCategory.owner_name,
            skippedCount
        };
    });

interface QueuedPublicCategoryCopyEntry {
    id: string;
    name: string;
    imageKey: string | null;
    createdAt: number;
}

interface PublicCategoryImageCopyInput {
    entry: Entry;
    queueId: string;
    createdAt: number;
}

function selectedOrderedEntries(orderedEntries: Entry[], sourceEntryIds: string[]) {
    if (!Array.isArray(sourceEntryIds)) {
        throw new Error("Selected entries are required");
    }

    const selectedEntryIds = Array.from(new Set(sourceEntryIds.map((id) => id.trim()).filter(Boolean)));
    if (selectedEntryIds.length === 0) {
        throw new Error("Select at least one entry to copy");
    }
    if (selectedEntryIds.length > BULK_OPERATION_CHUNK_SIZE) {
        throw new Error("Copy chunk is too large; try again.");
    }

    const selectedEntryIdSet = new Set(selectedEntryIds);
    const entries = orderedEntries.filter((entry) => selectedEntryIdSet.has(entry.id));
    if (entries.length !== selectedEntryIdSet.size) {
        throw new Error("Selected entries are no longer available");
    }

    return entries;
}

function prepareQueuedPublicCategoryEntries(
    inputs: PublicCategoryImageCopyInput[]
) {
    return inputs.map((input) => ({
        id: input.queueId,
        name: input.entry.name,
        imageKey: input.entry.imageKey,
        createdAt: input.createdAt
    }));
}

async function assertProfileSlugAvailable(userId: string, profileSlug: string) {
    const existing = await first<{ user_id: string }>(
        getDb()
            .prepare(`SELECT user_id FROM user_profiles WHERE slug = ? AND user_id != ?`)
            .bind(profileSlug, userId)
    );
    if (existing) {
        throw new Error("That public handle is already taken");
    }
}

async function assertCategoryNameAvailable(userId: string, categoryName: string) {
    if (!isWithinTextLimit(categoryName, MAX_CATEGORY_NAME_LENGTH)) {
        throw new Error(`Category name must be ${MAX_CATEGORY_NAME_LENGTH} characters or fewer`);
    }

    const existing = await first<{ id: string }>(
        getDb()
            .prepare(`SELECT id FROM categories WHERE user_id = ? AND name = ?`)
            .bind(userId, categoryName)
    );
    if (existing) {
        throw new Error("That category name already exists");
    }
}

async function listCopyTargetCategories(userId: string): Promise<ProfileCopyTargetCategory[]> {
    const rows = await all<Pick<CategoryRow, "id" | "name">>(
        getDb()
            .prepare(
                `SELECT id, name
         FROM categories
         WHERE user_id = ?
         ORDER BY sort_order ASC, name ASC`
            )
            .bind(userId)
    );

    return rows.map((row) => ({
        id: row.id,
        name: row.name
    }));
}

async function loadPublicCategories(
    userId: string,
    options: { isSelf: boolean; isFollower: boolean; profileSlug: string; viewerId: string }
): Promise<CategoryWithEntries[]> {
    const allowedVisibility = options.isSelf || options.isFollower ? ["followers", "public"] : ["public"];
    const categories = await all<CategoryRow & { active_entry_count: number; data_revision: string }>(
        getDb().prepare(`SELECT id, name, sort_order, created_at, is_public, visibility, active_entry_count, data_revision
          FROM categories WHERE user_id = ? AND visibility IN (${allowedVisibility.map(() => "?").join(", ")})
          ORDER BY sort_order, name`).bind(userId, ...allowedVisibility)
    );
    if (!categories.length) return [];
    const first = await readSharedShelf(getDb(), options.profileSlug, categories[0].id, options.viewerId);
    return categories.filter((category) => category.id !== categories[0].id || first).map((category) =>
        category.id === first?.id ? first : ({
            id: category.id, name: category.name, sortOrder: category.sort_order, createdAt: category.created_at,
            isPublic: category.visibility !== "private", visibility: category.visibility,
            entryCount: category.active_entry_count, revision: category.data_revision, entries: []
        })
    );
}

type FollowProfileListKind =
    | "following"
    | "followers"
    | "incoming_requests"
    | "outgoing_requests";

async function listFollowProfiles(
    userId: string,
    kind: FollowProfileListKind
): Promise<FollowProfileSummary[]> {
    if (kind === "following") {
        const rows = await all<FollowProfileRow>(
            getDb()
                .prepare(
                    `SELECT "user".id AS user_id, "user".name, "user".image,
                    user_profiles.slug, user_profiles.is_public,
                    user_follows.created_at, user_follows.accepted_at,
                    COUNT(categories.id) AS public_category_count,
                    CASE
                      WHEN reciprocal.status = 'accepted' THEN 'mutual'
                      ELSE 'following'
                    END AS relation_state
             FROM user_follows
             INNER JOIN "user" ON "user".id = user_follows.followed_user_id
             INNER JOIN user_profiles ON user_profiles.user_id = user_follows.followed_user_id
             LEFT JOIN categories ON categories.user_id = user_follows.followed_user_id
               AND categories.visibility = 'public'
             LEFT JOIN user_follows reciprocal
               ON reciprocal.follower_user_id = user_follows.followed_user_id
              AND reciprocal.followed_user_id = ?
              AND reciprocal.status = 'accepted'
             WHERE user_follows.follower_user_id = ?
               AND user_follows.status = 'accepted'
             GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
               user_profiles.is_public, user_follows.created_at, user_follows.accepted_at,
               reciprocal.status
             ORDER BY lower("user".name) ASC, user_profiles.slug ASC`
                )
                .bind(userId, userId)
        );
        return rows.map(mapFollowProfile);
    }

    if (kind === "followers") {
        const rows = await all<FollowProfileRow>(
            getDb()
                .prepare(
                    `SELECT "user".id AS user_id, "user".name, "user".image,
                    user_profiles.slug, user_profiles.is_public,
                    user_follows.created_at, user_follows.accepted_at,
                    COUNT(categories.id) AS public_category_count,
                    CASE
                      WHEN reciprocal.status = 'accepted' THEN 'mutual'
                      WHEN reciprocal.status = 'pending' THEN 'requested'
                      ELSE 'follows_you'
                    END AS relation_state
             FROM user_follows
             INNER JOIN "user" ON "user".id = user_follows.follower_user_id
             INNER JOIN user_profiles ON user_profiles.user_id = user_follows.follower_user_id
             LEFT JOIN categories ON categories.user_id = user_follows.follower_user_id
               AND categories.visibility = 'public'
             LEFT JOIN user_follows reciprocal
               ON reciprocal.follower_user_id = ?
              AND reciprocal.followed_user_id = user_follows.follower_user_id
              AND reciprocal.status IN ('pending', 'accepted')
             WHERE user_follows.followed_user_id = ?
               AND user_follows.status = 'accepted'
             GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
               user_profiles.is_public, user_follows.created_at, user_follows.accepted_at,
               reciprocal.status
             ORDER BY lower("user".name) ASC, user_profiles.slug ASC`
                )
                .bind(userId, userId)
        );
        return rows.map(mapFollowProfile);
    }

    if (kind === "incoming_requests") {
        const rows = await all<FollowProfileRow>(
            getDb()
                .prepare(
                    `SELECT "user".id AS user_id, "user".name, "user".image,
                    user_profiles.slug, user_profiles.is_public,
                    user_follows.created_at, user_follows.accepted_at,
                    COUNT(categories.id) AS public_category_count,
                    'incoming_request' AS relation_state
             FROM user_follows
             INNER JOIN "user" ON "user".id = user_follows.follower_user_id
             INNER JOIN user_profiles ON user_profiles.user_id = user_follows.follower_user_id
             LEFT JOIN categories ON categories.user_id = user_follows.follower_user_id
               AND categories.visibility = 'public'
             WHERE user_follows.followed_user_id = ?
               AND user_follows.status = 'pending'
             GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
               user_profiles.is_public, user_follows.created_at, user_follows.accepted_at
             ORDER BY user_follows.created_at ASC`
                )
                .bind(userId)
        );
        return rows.map(mapFollowProfile);
    }

    const rows = await all<FollowProfileRow>(
        getDb()
            .prepare(
                `SELECT "user".id AS user_id, "user".name, "user".image,
                user_profiles.slug, user_profiles.is_public,
                user_follows.created_at, user_follows.accepted_at,
                COUNT(categories.id) AS public_category_count,
                'requested' AS relation_state
         FROM user_follows
         INNER JOIN "user" ON "user".id = user_follows.followed_user_id
         INNER JOIN user_profiles ON user_profiles.user_id = user_follows.followed_user_id
         LEFT JOIN categories ON categories.user_id = user_follows.followed_user_id
           AND categories.visibility = 'public'
         WHERE user_follows.follower_user_id = ?
           AND user_follows.status = 'pending'
         GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
           user_profiles.is_public, user_follows.created_at, user_follows.accepted_at
         ORDER BY user_follows.created_at ASC`
            )
            .bind(userId)
    );
    return rows.map(mapFollowProfile);
}

async function listBlockedProfiles(userId: string): Promise<FollowProfileSummary[]> {
    const rows = await all<FollowProfileRow>(
        getDb()
            .prepare(
                `SELECT "user".id AS user_id, "user".name, "user".image,
                user_profiles.slug, user_profiles.is_public,
                user_blocks.created_at, NULL AS accepted_at,
                COUNT(categories.id) AS public_category_count,
                'none' AS relation_state
         FROM user_blocks
         INNER JOIN "user" ON "user".id = user_blocks.blocked_user_id
         INNER JOIN user_profiles ON user_profiles.user_id = user_blocks.blocked_user_id
         LEFT JOIN categories ON categories.user_id = user_blocks.blocked_user_id
           AND categories.visibility = 'public'
         WHERE user_blocks.blocker_user_id = ?
         GROUP BY "user".id, "user".name, "user".image, user_profiles.slug,
           user_profiles.is_public, user_blocks.created_at
         ORDER BY user_blocks.created_at DESC, lower("user".name) ASC`
            )
            .bind(userId)
    );

    return rows.map(mapFollowProfile);
}

function mapFollowProfile(row: FollowProfileRow): FollowProfileSummary {
    return {
        userId: row.user_id,
        name: row.name,
        imageKey: row.image,
        slug: row.slug,
        isPublic: Boolean(row.is_public),
        publicCategoryCount: row.public_category_count,
        relationState: row.relation_state,
        createdAt: row.created_at,
        acceptedAt: row.accepted_at
    };
}

function mapFollowSearchRow(row: FollowSearchRow): FollowProfileSummary {
    const relationState = deriveFollowRelationState(row.outgoing_status, row.incoming_status);
    const createdAt = row.outgoing_created_at ?? row.incoming_created_at ?? 0;
    const acceptedAt = row.outgoing_accepted_at ?? row.incoming_accepted_at ?? null;

    return {
        userId: row.user_id,
        name: row.name,
        imageKey: row.image,
        slug: row.slug,
        isPublic: Boolean(row.is_public),
        publicCategoryCount: row.public_category_count,
        relationState,
        createdAt,
        acceptedAt
    };
}

async function getFollowRelationState(
    followerUserId: string,
    followedUserId: string
): Promise<FollowRelationState> {
    const rows = await getFollowRelationRows(followerUserId, followedUserId);
    return deriveFollowRelationState(rows.outgoingStatus, rows.incomingStatus);
}

/** Accepted follower / following totals shown in the public profile header. */
async function getFollowCounts(userId: string): Promise<{ followerCount: number; followingCount: number }> {
    const row = await first<{ follower_count: number; following_count: number }>(
        getDb()
            .prepare(
                `SELECT
           (SELECT COUNT(*) FROM user_follows WHERE followed_user_id = ? AND status = 'accepted') AS follower_count,
           (SELECT COUNT(*) FROM user_follows WHERE follower_user_id = ? AND status = 'accepted') AS following_count`
            )
            .bind(userId, userId)
    );
    return {
        followerCount: Number(row?.follower_count ?? 0),
        followingCount: Number(row?.following_count ?? 0)
    };
}

async function getFollowRelationRows(
    followerUserId: string,
    followedUserId: string
): Promise<{ outgoingStatus: FollowStatus | null; incomingStatus: FollowStatus | null }> {
    if (followerUserId === followedUserId) {
        return { outgoingStatus: null, incomingStatus: null };
    }

    const rows = await all<{
        follower_user_id: string;
        followed_user_id: string;
        status: FollowStatus;
    }>(
        getDb()
            .prepare(
                `SELECT follower_user_id, followed_user_id, status
         FROM user_follows
         WHERE (follower_user_id = ? AND followed_user_id = ?)
            OR (follower_user_id = ? AND followed_user_id = ?)`
            )
            .bind(followerUserId, followedUserId, followedUserId, followerUserId)
    );

    let outgoingStatus: FollowStatus | null = null;
    let incomingStatus: FollowStatus | null = null;
    for (const row of rows) {
        if (row.follower_user_id === followerUserId && row.followed_user_id === followedUserId) {
            outgoingStatus = row.status;
        } else if (row.follower_user_id === followedUserId && row.followed_user_id === followerUserId) {
            incomingStatus = row.status;
        }
    }

    return { outgoingStatus, incomingStatus };
}

async function getBlockRelation(
    viewerUserId: string,
    profileUserId: string
): Promise<{ viewerBlockedTarget: boolean; targetBlockedViewer: boolean }> {
    if (viewerUserId === profileUserId) {
        return { viewerBlockedTarget: false, targetBlockedViewer: false };
    }

    const rows = await all<{
        blocker_user_id: string;
        blocked_user_id: string;
    }>(
        getDb()
            .prepare(
                `SELECT blocker_user_id, blocked_user_id
         FROM user_blocks
         WHERE (blocker_user_id = ? AND blocked_user_id = ?)
            OR (blocker_user_id = ? AND blocked_user_id = ?)`
            )
            .bind(viewerUserId, profileUserId, profileUserId, viewerUserId)
    );

    let viewerBlockedTarget = false;
    let targetBlockedViewer = false;
    for (const row of rows) {
        if (row.blocker_user_id === viewerUserId && row.blocked_user_id === profileUserId) {
            viewerBlockedTarget = true;
        } else if (row.blocker_user_id === profileUserId && row.blocked_user_id === viewerUserId) {
            targetBlockedViewer = true;
        }
    }

    return { viewerBlockedTarget, targetBlockedViewer };
}

function normalizeProfileSlug(value: string) {
    const slug = slugifyProfileInput(value);
    if (slug.length < MIN_PROFILE_SLUG_LENGTH) {
        throw new Error(`Public handle must be at least ${MIN_PROFILE_SLUG_LENGTH} characters`);
    }

    return slug;
}

function normalizeActivityVisibility(value: ActivityVisibility) {
    if (value === "off" || value === "followers" || value === "public") {
        return value;
    }

    throw new Error("Activity visibility is invalid");
}

function parseProfileSlugInput(value: string) {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error("Public handle is required");
    }

    try {
        const url = new URL(trimmed);
        const profilePathIndex = url.pathname.split("/").findIndex((part) => part === "u");
        const profilePathSlug = profilePathIndex >= 0
            ? url.pathname.split("/")[profilePathIndex + 1]
            : url.pathname.split("/").filter(Boolean).at(-1);
        return normalizeProfileSlug(profilePathSlug ?? trimmed);
    } catch {
        return normalizeProfileSlug(trimmed.replace(/^@/, ""));
    }
}
