import { NextResponse, NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthenticatedUser, isSessionOwner } from "@/lib/api-auth";
import { generateSessionApiKey, hashSessionApiKey } from "@/lib/session-access";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ sessionId: string }> };

/** Only the session's owner (or a superadmin) manages its key; the key itself cannot. */
async function authorize(request: NextRequest, sessionId: string) {
    const user = await getAuthenticatedUser(request);
    if (!user) {
        return NextResponse.json({ status: false, message: "Unauthorized", error: "Unauthorized" }, { status: 401 });
    }
    if (!(await isSessionOwner(user.id, user.role, sessionId))) {
        return NextResponse.json({ status: false, message: "Forbidden - Only the session owner can manage its API key", error: "Forbidden" }, { status: 403 });
    }
    return null;
}

// GET: whether the session has a key (the key itself is never returned again)
export async function GET(request: NextRequest, { params }: Params) {
    const { sessionId } = await params;
    try {
        const denied = await authorize(request, sessionId);
        if (denied) return denied;

        const session = await prisma.session.findUnique({
            where: { sessionId },
            select: { apiKeyHash: true, apiKeyCreatedAt: true }
        });
        if (!session) {
            return NextResponse.json({ status: false, message: "Session not found", error: "Session not found" }, { status: 404 });
        }

        return NextResponse.json({
            status: true,
            message: "Session API key status fetched",
            data: { hasKey: !!session.apiKeyHash, createdAt: session.apiKeyCreatedAt }
        });
    } catch (error) {
        console.error("Get session API key error:", error);
        return NextResponse.json({ status: false, message: "Failed to fetch session API key", error: "Failed to fetch session API key" }, { status: 500 });
    }
}

// POST: create the key, or replace the current one (the old key stops working)
export async function POST(request: NextRequest, { params }: Params) {
    const { sessionId } = await params;
    try {
        const denied = await authorize(request, sessionId);
        if (denied) return denied;

        const apiKey = generateSessionApiKey();
        const createdAt = new Date();
        const updated = await prisma.session.updateMany({
            where: { sessionId },
            data: { apiKeyHash: hashSessionApiKey(apiKey), apiKeyCreatedAt: createdAt }
        });
        if (updated.count === 0) {
            return NextResponse.json({ status: false, message: "Session not found", error: "Session not found" }, { status: 404 });
        }

        return NextResponse.json({
            status: true,
            message: "Session API key generated. Store it now: it is not shown again.",
            data: { apiKey, createdAt }
        });
    } catch (error) {
        console.error("Generate session API key error:", error);
        return NextResponse.json({ status: false, message: "Failed to generate session API key", error: "Failed to generate session API key" }, { status: 500 });
    }
}

// DELETE: revoke the key
export async function DELETE(request: NextRequest, { params }: Params) {
    const { sessionId } = await params;
    try {
        const denied = await authorize(request, sessionId);
        if (denied) return denied;

        await prisma.session.updateMany({
            where: { sessionId },
            data: { apiKeyHash: null, apiKeyCreatedAt: null }
        });

        return NextResponse.json({ status: true, message: "Session API key revoked" });
    } catch (error) {
        console.error("Revoke session API key error:", error);
        return NextResponse.json({ status: false, message: "Failed to revoke session API key", error: "Failed to revoke session API key" }, { status: 500 });
    }
}
