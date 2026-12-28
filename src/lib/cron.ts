import cron from "node-cron";
import cronParser from "cron-parser";
import type { ScheduledMessage } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { waManager } from "@/modules/whatsapp/manager";
import { logger } from "./logger";

const DEFAULT_TIMEZONE = "Asia/Jakarta";

/** Messages being sent right now, so that the next tick does not send them again. */
const inFlight = new Set<string>();

export function nextOccurrence(cronExpression: string, timezone: string, from = new Date()): Date {
    return cronParser.parse(cronExpression, { tz: timezone, currentDate: from }).next().toDate();
}

function buildContent(msg: ScheduledMessage) {
    if (!msg.mediaUrl) return { text: msg.content || "" };

    const media = { url: msg.mediaUrl };
    const caption = msg.content ? { caption: msg.content } : {};
    switch (msg.mediaType) {
        case "image": return { image: media, ...caption };
        case "video": return { video: media, ...caption };
        case "audio": return { audio: media };
        default: return {
            document: media,
            mimetype: "application/octet-stream",
            fileName: msg.mediaUrl.split("/").pop() || "file",
            ...caption
        };
    }
}

async function sendScheduledMessage(msg: ScheduledMessage, sessionId: string, timezone: string) {
    const instance = waManager.getInstance(sessionId);
    if (!instance?.socket || instance.status !== "CONNECTED") {
        logger.warn("Cron", `Session ${sessionId} not connected. Message ${msg.id} stays pending.`);
        return;
    }

    // Work out the next run first: a schedule that cannot advance would be sent again every minute.
    let nextRun: Date | null = null;
    if (msg.cronExpression) {
        try {
            nextRun = nextOccurrence(msg.cronExpression, timezone);
        } catch (error) {
            logger.error("Cron", `Invalid recurrence for ${msg.id}`, error);
            await prisma.scheduledMessage.update({ where: { id: msg.id }, data: { status: "FAILED" } });
            return;
        }
    }

    let sent = true;
    try {
        logger.info("Cron", `Sending to ${msg.jid}`);
        await instance.socket.sendMessage(msg.jid, buildContent(msg));
    } catch (error) {
        sent = false;
        logger.error("Cron", `Sending ${msg.id} failed`, error);
    }

    await prisma.scheduledMessage.update({
        where: { id: msg.id },
        data: nextRun ? { sendAt: nextRun } : { status: sent ? "SENT" : "FAILED" }
    });
}

export async function sendDueMessages() {
    const due = await prisma.scheduledMessage.findMany({
        where: { status: "PENDING", sendAt: { lte: new Date() } },
        include: { session: { select: { sessionId: true } } },
        orderBy: { sendAt: "asc" }
    });
    const messages = due.filter((msg) => !inFlight.has(msg.id));
    if (messages.length === 0) return;

    logger.info("Cron", `Found ${messages.length} messages to send`);
    messages.forEach((msg) => inFlight.add(msg.id));

    try {
        const config = await prisma.systemConfig.findUnique({ where: { id: "default" }, select: { timezone: true } });
        const timezone = config?.timezone || DEFAULT_TIMEZONE;

        // Keep order within a session, but do not let a slow session hold up the others.
        const bySession = new Map<string, typeof messages>();
        for (const msg of messages) {
            const queue = bySession.get(msg.session.sessionId);
            if (queue) queue.push(msg);
            else bySession.set(msg.session.sessionId, [msg]);
        }
        await Promise.all(Array.from(bySession, async ([sessionId, queue]) => {
            for (const msg of queue) {
                try {
                    await sendScheduledMessage(msg, sessionId, timezone);
                } catch (error) {
                    logger.error("Cron", `Could not update scheduled message ${msg.id}`, error);
                } finally {
                    inFlight.delete(msg.id);
                }
            }
        }));
    } finally {
        messages.forEach((msg) => inFlight.delete(msg.id));
    }
}

export function initScheduler() {
    // Run every minute
    cron.schedule("* * * * *", () =>
        sendDueMessages().catch((error) => logger.error("Cron", "Scheduler error:", error)));

    logger.info("Cron", "Scheduler initialized");
}
