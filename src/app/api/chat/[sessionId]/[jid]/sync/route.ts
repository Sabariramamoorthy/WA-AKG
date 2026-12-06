import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAuthenticatedUser, canAccessSession } from "@/lib/api-auth";
import { waManager } from "@/modules/whatsapp/manager";

/**
 * Best-effort on-demand history pull for one chat.
 * WhatsApp only returns chunks older than the cursor message; still useful to
 * nudge the phone after a linked-device gap.
 */
export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ sessionId: string; jid: string }> }
) {
    const { sessionId, jid } = await params;
    const decodedJid = decodeURIComponent(jid);

    try {
        const user = await getAuthenticatedUser(request);
        if (!user) {
            return NextResponse.json({ status: false, message: "Unauthorized" }, { status: 401 });
        }
        if (!(await canAccessSession(user.id, user.role, sessionId))) {
            return NextResponse.json({ status: false, message: "Forbidden" }, { status: 403 });
        }

        const session = await prisma.session.findUnique({
            where: { sessionId },
            select: { id: true }
        });
        if (!session) {
            return NextResponse.json({ status: false, message: "Session not found" }, { status: 404 });
        }

        const instance = waManager.getInstance(sessionId);
        const sock = instance?.socket as any;
        if (!sock?.fetchMessageHistory) {
            return NextResponse.json({ status: false, message: "Session socket not connected" }, { status: 409 });
        }

        const contact = await prisma.contact.findFirst({
            where: {
                sessionId: session.id,
                OR: [{ jid: decodedJid }, { lid: decodedJid }, { remoteJidAlt: decodedJid }]
            },
            select: { jid: true, lid: true, remoteJidAlt: true }
        });
        const aliases = Array.from(new Set([
            decodedJid,
            contact?.jid,
            contact?.lid,
            contact?.remoteJidAlt
        ].filter(Boolean) as string[]));

        const latest = await prisma.message.findFirst({
            where: { sessionId: session.id, remoteJid: { in: aliases } },
            orderBy: { timestamp: "desc" },
            select: { remoteJid: true, keyId: true, timestamp: true, fromMe: true }
        });
        if (!latest) {
            return NextResponse.json({ status: false, message: "No local messages to use as sync cursor" }, { status: 404 });
        }

        const tsSec = Math.floor(new Date(latest.timestamp).getTime() / 1000);
        await sock.fetchMessageHistory(
            50,
            { remoteJid: latest.remoteJid, id: latest.keyId, fromMe: !!latest.fromMe },
            tsSec
        );

        try {
            await sock.presenceSubscribe(latest.remoteJid);
        } catch {
            // optional
        }

        return NextResponse.json({
            status: true,
            message: "History sync requested",
            data: { cursor: latest, aliases }
        });
    } catch (error) {
        console.error("Chat sync error:", error);
        return NextResponse.json({ status: false, message: "Internal Server Error" }, { status: 500 });
    }
}
