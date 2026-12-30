import crypto from "crypto";
import { prisma } from "./prisma";

/**
 * Session API keys
 *
 * A session key (`was_...`) belongs to one session and may only act on it.
 * A caller authenticated with one is the session's owner, but carries a role
 * of `SESSION_KEY:<session db id>` instead of the owner's real role. Every
 * access check already receives the role, so the limit holds in all of them
 * without each route having to know about session keys.
 */
export const SESSION_KEY_PREFIX = "was_";
const SESSION_KEY_ROLE_PREFIX = "SESSION_KEY:";

export function generateSessionApiKey(): string {
    return `${SESSION_KEY_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashSessionApiKey(apiKey: string): string {
    return crypto.createHash("sha256").update(apiKey).digest("hex");
}

export function sessionKeyRole(dbSessionId: string): string {
    return `${SESSION_KEY_ROLE_PREFIX}${dbSessionId}`;
}

/** The db id of the one session this role is limited to, or null for a normal user role. */
export function sessionKeyScope(role: string | null | undefined): string | null {
    return role?.startsWith(SESSION_KEY_ROLE_PREFIX) ? role.slice(SESSION_KEY_ROLE_PREFIX.length) : null;
}

/**
 * Global webhooks (not tied to a session) belong to the account, so a session
 * key must not see or change them. Returns an id that matches no user for one.
 */
export function globalWebhookOwnerId(user: { id: string; role: string }): string {
    return sessionKeyScope(user.role) ? "session-key-has-no-global-webhooks" : user.id;
}

/** API areas whose routes are `/api/<area>/<sessionId>/...` */
const SESSION_KEY_AREAS = new Set([
    "sessions", "messages", "chat", "chats", "contacts", "groups", "labels",
    "profile", "scheduler", "autoreplies", "webhooks", "mcp"
]);

/**
 * Whether a session key may call this endpoint at all. Anything not about its
 * own session is refused: listing or creating sessions, users, system settings.
 * It also cannot share, delete or re-key the session; those stay with the owner.
 */
export function sessionKeyAllowsRequest(method: string, pathname: string, sessionId: string): boolean {
    let parts: string[];
    try {
        parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
        return false;
    }
    if (parts[0] !== "api") return false;

    // Media files: the route itself checks the file belongs to an accessible session
    if (parts[1] === "media") return parts.length === 3 && method.toUpperCase() === "GET";

    let rest = parts.slice(1);
    if (rest[0] === "system" && rest[1] === "monitor") {
        rest = rest.slice(1); // /api/system/monitor/<sessionId>
    } else if (!SESSION_KEY_AREAS.has(rest[0])) {
        return false;
    }
    if (rest[1] !== sessionId) return false;

    if (rest[0] === "sessions") {
        if (rest[2] === "access" || rest[2] === "api-key") return false;
        if (rest[2] === "settings" && method.toUpperCase() === "DELETE") return false;
    }
    return true;
}

/** Look up the session a `was_` key belongs to. Null when the key is unknown. */
export async function findSessionByApiKey(apiKey: string) {
    if (!apiKey.startsWith(SESSION_KEY_PREFIX)) return null;
    return prisma.session.findUnique({
        where: { apiKeyHash: hashSessionApiKey(apiKey) },
        select: {
            id: true,
            sessionId: true,
            user: { select: { id: true, email: true, name: true } }
        }
    });
}

// Role hierarchy for permission checks
export const ROLE_HIERARCHY = {
    SUPERADMIN: 3,
    STAFF: 2,
    USER: 1
} as const;

export type Role = keyof typeof ROLE_HIERARCHY;

/**
 * Check if user has required role level
 */
export function hasRole(userRole: string, requiredRole: Role): boolean {
    const userLevel = ROLE_HIERARCHY[userRole as Role] || 0;
    const requiredLevel = ROLE_HIERARCHY[requiredRole] || 0;
    return userLevel >= requiredLevel;
}

/**
 * Check if user is admin (SUPERADMIN or has admin privileges)
 */
export function isAdmin(userRole: string): boolean {
    return userRole === "SUPERADMIN";
}

/**
 * Check if user can access a session
 * - SUPERADMIN can access all sessions
 * - Other users can access their own sessions OR sessions shared with them
 */
export async function canAccessSession(userId: string, userRole: string, sessionId: string): Promise<boolean> {
    // A session API key reaches its own session and nothing else
    const scope = sessionKeyScope(userRole);
    if (scope) {
        const scoped = await prisma.session.findFirst({
            where: { id: scope, OR: [{ id: sessionId }, { sessionId }] },
            select: { id: true }
        });
        return !!scoped;
    }

    if (isAdmin(userRole)) {
        return true;
    }

    // Check if session belongs to user (ownership)
    const session = await prisma.session.findFirst({
        where: {
            OR: [
                { id: sessionId, userId },
                { sessionId: sessionId, userId }
            ]
        }
    });

    if (session) return true;

    // Check if user has shared access
    const dbSession = await prisma.session.findFirst({
        where: {
            OR: [
                { id: sessionId },
                { sessionId: sessionId }
            ]
        },
        select: { id: true }
    });

    if (!dbSession) return false;

    const sharedAccess = await prisma.sessionAccess.findUnique({
        where: {
            sessionId_userId: {
                sessionId: dbSession.id,
                userId
            }
        }
    });

    return !!sharedAccess;
}

/**
 * Check if user is the actual owner of a session (not just shared access)
 * Used for protecting management endpoints (e.g. granting/revoking access)
 */
export async function isSessionOwner(userId: string, userRole: string, sessionId: string): Promise<boolean> {
    // Owner-only actions (sharing, key management) are not open to a session API key
    if (sessionKeyScope(userRole)) {
        return false;
    }

    if (isAdmin(userRole)) {
        return true;
    }

    const session = await prisma.session.findFirst({
        where: {
            OR: [
                { id: sessionId, userId },
                { sessionId: sessionId, userId }
            ]
        }
    });

    return !!session;
}

/**
 * Get sessions that user can access
 * - SUPERADMIN sees all
 * - Others see only their own + shared
 */
export async function getAccessibleSessions(userId: string, userRole: string) {
    const scope = sessionKeyScope(userRole);
    if (scope) {
        return prisma.session.findMany({
            where: { id: scope },
            include: {
                user: { select: { name: true, email: true } },
                botConfig: true
            }
        });
    }

    if (isAdmin(userRole)) {
        return prisma.session.findMany({
            orderBy: { createdAt: 'desc' },
            include: {
                user: {
                    select: {
                        name: true,
                        email: true
                    }
                },
                botConfig: true,
                webhooks: true,
                _count: {
                    select: {
                        contacts: true,
                        messages: true,
                        groups: true,
                        autoReplies: true,
                        scheduledMessages: true
                    }
                }
            }
        });
    }

    // Get sessions owned by user + sessions shared with user
    const [ownedSessions, sharedAccess] = await Promise.all([
        prisma.session.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            include: {
                user: {
                    select: {
                        name: true,
                        email: true
                    }
                },
                botConfig: true,
                webhooks: true,
                _count: {
                    select: {
                        contacts: true,
                        messages: true,
                        groups: true,
                        autoReplies: true,
                        scheduledMessages: true
                    }
                }
            }
        }),
        prisma.sessionAccess.findMany({
            where: { userId },
            select: { sessionId: true }
        })
    ]);

    if (sharedAccess.length === 0) return ownedSessions;

    const sharedSessionIds = sharedAccess.map(a => a.sessionId);
    const ownedIds = new Set(ownedSessions.map(s => s.id));
    const missingIds = sharedSessionIds.filter(id => !ownedIds.has(id));

    if (missingIds.length === 0) return ownedSessions;

    const sharedSessions = await prisma.session.findMany({
        where: { id: { in: missingIds } },
        orderBy: { createdAt: 'desc' },
        include: {
            user: {
                select: {
                    name: true,
                    email: true
                }
            },
            botConfig: true,
            webhooks: true,
            _count: {
                select: {
                    contacts: true,
                    messages: true,
                    groups: true,
                    autoReplies: true,
                    scheduledMessages: true
                }
            }
        }
    });

    const sanitizedShared = sharedSessions.map(session => ({
        ...session,
        webhooks: (session.webhooks || []).map((wh: any) => {
            const { secret, ...safeWh } = wh;
            return safeWh;
        })
    }));

    return [...ownedSessions, ...sanitizedShared];
}
