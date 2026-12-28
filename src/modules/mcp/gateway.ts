import { prisma } from "@/lib/prisma";
import { ChatService } from "@/modules/whatsapp/chat.service";
import { waManager } from "@/modules/whatsapp/manager";
import { McpToolError, type WhatsAppGateway } from "./server";

interface McpSession {
    /** Database id, used as the foreign key on messages, contacts and groups */
    id: string;
    /** Public id, used by the WhatsApp manager and in URLs */
    sessionId: string;
    name: string;
    status: string;
}

interface StoredMessage {
    keyId: string;
    remoteJid: string;
    senderJid: string | null;
    pushName: string | null;
    fromMe: boolean;
    type: string;
    content: string | null;
    mediaUrl: string | null;
    timestamp: Date;
    quoteId: string | null;
}

function formatMessage(m: StoredMessage) {
    return {
        id: m.keyId,
        chat: m.remoteJid,
        from: m.fromMe ? "me" : m.senderJid,
        fromName: m.fromMe ? undefined : m.pushName ?? undefined,
        timestamp: m.timestamp.toISOString(),
        type: m.type,
        text: m.content,
        mediaUrl: m.mediaUrl ?? undefined,
        replyToMessageId: m.quoteId ?? undefined
    };
}

/** Binds the MCP tools to one session's stored data and live socket. */
export function createWhatsAppGateway(session: McpSession): WhatsAppGateway {
    const connectedSocket = () => {
        const instance = waManager.getInstance(session.sessionId);
        if (!instance?.socket || instance.status !== "CONNECTED") {
            throw new McpToolError(
                `WhatsApp session '${session.sessionId}' is not connected. Start it or scan its QR code in the WA-AKG dashboard.`
            );
        }
        return instance.socket;
    };

    const lookupNumber = async (jid: string) => {
        const [result] = (await connectedSocket().onWhatsApp(jid)) ?? [];
        return result?.exists ? result.jid : null;
    };

    /** WhatsApp accepts messages to unregistered numbers silently, so check those first. */
    const resolveRecipient = async (jid: string) => {
        connectedSocket();
        if (!jid.endsWith("@s.whatsapp.net")) return jid;
        const registered = await lookupNumber(jid);
        if (!registered) throw new McpToolError(`${jid.split("@")[0]} is not registered on WhatsApp. Nothing was sent.`);
        return registered;
    };

    const send = async (to: string, payload: object, replyToMessageId?: string) => {
        const jid = await resolveRecipient(to);
        const result = await ChatService.sendTextMessage(session.sessionId, jid, payload, undefined, replyToMessageId);
        return { sent: true, chat: jid, messageId: result?.key?.id ?? null };
    };

    return {
        async getStatus() {
            const instance = waManager.getInstance(session.sessionId);
            const user = instance?.socket?.user;
            return {
                sessionId: session.sessionId,
                name: session.name,
                status: instance?.status ?? session.status,
                account: user ? { jid: user.id, name: user.name } : null,
                connectedSince: instance?.status === "CONNECTED" ? instance.startTime?.toISOString() : undefined
            };
        },

        async listChats({ filter, search, limit, before }) {
            const chats = await ChatService.getChatsList(session.id, limit, before, search, filter);
            return {
                chats: chats.map(({ jid, name, notify, lastMessage }) => ({ jid, name: name || notify, lastMessage }))
            };
        },

        async readMessages({ jid, limit, before }) {
            const { messages, hasMore } = await ChatService.getMessages(session.id, jid, limit, before);
            return { messages: messages.map(formatMessage), hasMore };
        },

        async searchMessages({ query, jid, limit }) {
            let chatFilter = {};
            if (jid) {
                // One person can be stored under a phone JID and a LID.
                const contact = await prisma.contact.findFirst({
                    where: { sessionId: session.id, OR: [{ jid }, { lid: jid }, { remoteJidAlt: jid }] },
                    select: { jid: true, lid: true, remoteJidAlt: true }
                });
                const jids = [jid, contact?.jid, contact?.lid, contact?.remoteJidAlt].filter((j): j is string => !!j);
                chatFilter = { remoteJid: { in: jids } };
            }
            const messages = await prisma.message.findMany({
                where: { sessionId: session.id, content: { contains: query }, ...chatFilter },
                orderBy: { timestamp: "desc" },
                take: limit
            });
            return { messages: messages.map(formatMessage) };
        },

        async searchContacts({ query, limit }) {
            const digits = query.replace(/[\s()+.-]/g, "");
            const contacts = await prisma.contact.findMany({
                where: {
                    sessionId: session.id,
                    OR: [
                        { name: { contains: query } },
                        { notify: { contains: query } },
                        { verifiedName: { contains: query } },
                        ...(/^\d+$/.test(digits) ? [{ jid: { contains: digits } }, { remoteJidAlt: { contains: digits } }] : [])
                    ]
                },
                select: { jid: true, name: true, notify: true, verifiedName: true, remoteJidAlt: true },
                orderBy: { updatedAt: "desc" },
                take: limit
            });
            return {
                contacts: contacts.map((c) => ({
                    jid: c.jid.endsWith("@lid") && c.remoteJidAlt ? c.remoteJidAlt : c.jid,
                    name: c.name || c.notify || c.verifiedName
                }))
            };
        },

        async listGroups({ search, limit }) {
            const groups = await prisma.group.findMany({
                where: { sessionId: session.id, ...(search ? { subject: { contains: search } } : {}) },
                select: { jid: true, subject: true, description: true, participants: true, announce: true },
                orderBy: { subject: "asc" },
                take: limit
            });
            return {
                groups: groups.map((g) => ({
                    jid: g.jid,
                    name: g.subject,
                    description: g.description,
                    participantCount: Array.isArray(g.participants) ? g.participants.length : null,
                    onlyAdminsCanSend: g.announce ?? false
                }))
            };
        },

        async checkNumber(jid) {
            const registered = await lookupNumber(jid);
            return { number: jid.split("@")[0], onWhatsApp: registered !== null, jid: registered };
        },

        async sendText({ jid, text, replyToMessageId }) {
            if (replyToMessageId) {
                const quoted = await prisma.message.findUnique({
                    where: { sessionId_keyId: { sessionId: session.id, keyId: replyToMessageId } },
                    select: { id: true }
                });
                if (!quoted) throw new McpToolError(`Message '${replyToMessageId}' was not found. Nothing was sent.`);
            }
            return send(jid, { text }, replyToMessageId);
        },

        async sendMedia({ jid, type, url, caption, fileName, mimetype }) {
            // ChatService downloads the URL with SSRF protection and size limits.
            const extra = type === "document"
                ? {
                    fileName: fileName || new URL(url).pathname.split("/").pop() || "document",
                    mimetype: mimetype || "application/octet-stream"
                }
                : mimetype ? { mimetype } : {};
            try {
                return await send(jid, { [type]: { url }, ...(caption ? { caption } : {}), ...extra });
            } catch (error) {
                if (error instanceof Error && error.message.startsWith("Failed to fetch")) {
                    throw new McpToolError(`${error.message}. Nothing was sent.`);
                }
                throw error;
            }
        }
    };
}
