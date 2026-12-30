import makeWASocket, {
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    WASocket,
    ConnectionState
} from "@whiskeysockets/baileys";
import { prisma } from "@/lib/prisma";
import { usePrismaAuthState } from "./auth/usePrismaAuthState";
import { Server } from "socket.io";
import pino from "pino";
import { bindSessionStore } from "./store";
import { syncGroups } from "./store/groups";
import { bindContactSync } from "./store/contacts";
import { bindAutoReply } from "./store/autoreply";
import { bindPpGuard } from "./store/ppguard";
import { antispam } from "./antispam";
import { logger } from "@/lib/logger";
import { resolveOutgoingMedia } from "@/lib/outgoing-media";
import { isInteractiveContent, handleInteractiveMessageDispatch } from "./interactive";

/** How many sent messages a connector session keeps in memory for WhatsApp's resend requests. */
const SENT_CACHE_MAX = 1000;

/** Soft cap for logging / backoff only — we no longer permanent-stop after N flaps. */
const RECONNECT_BACKOFF_CAP_MS = 5 * 60 * 1000;

/**
 * Resolve the WhatsApp Web client version dynamically.
 * `fetchLatestBaileysVersion` only tracks the Baileys repo and can trail the
 * live client version, which makes WhatsApp close the handshake with
 * 405/428 "Connection Failure" before any QR is emitted. Prefer the version
 * WhatsApp Web itself serves, and only fall back when that fetch fails.
 * Neither helper throws: they return `{ version, isLatest, error }`.
 */
async function resolveWaWebVersion(): Promise<[number, number, number] | undefined> {
    let lastGood: [number, number, number] | undefined;
    for (const fetchVersion of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
        try {
            const { version, isLatest, error } = await fetchVersion();
            if (version) lastGood = version as [number, number, number];
            if (error) logger.warn("Instance", `WA version fetch failed: ${String(error)}`);
            if (isLatest) return version as [number, number, number];
        } catch (e) {
            logger.warn("Instance", "WA version fetch threw", e);
        }
    }
    return lastGood;
}

export class WhatsAppInstance {
    socket: WASocket | null = null;
    qr: string | null = null;
    rq: string | null = null;
    status: string = "DISCONNECTED";
    sessionId: string;
    userId: string;
    io: Server;
    config: any = {};
    startTime: Date | null = null;
    pairingCode: string | null = null;
    /** false = connector mode: messages are relayed to webhooks, never stored */
    saveMessages: boolean = true;
    /** Connector mode only: recently sent messages by id, since there is no Message row to resend from */
    private sentCache = new Map<string, any>();

    isStopped: boolean = false;
    private reconnectCount: number = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private initInFlight: boolean = false;
    /** Called when instance auto-stops or logs out — lets manager remove it from Map */
    onRemovedFromManager: (() => void) | null = null;

    constructor(sessionId: string, userId: string, io: Server) {
        this.sessionId = sessionId;
        this.userId = userId;
        this.io = io;
    }

    async init() {
        if (this.isStopped) return;
        if (this.initInFlight) {
            logger.debug("Instance", `Init already in flight for ${this.sessionId}, skipping overlap`);
            return;
        }
        this.initInFlight = true;
        this.clearReconnectTimer(); // This attempt replaces a scheduled one
        try {
            await this.initSocket();
        } catch (error) {
            // Without this, one failed attempt (e.g. the database is briefly down) would leave the session offline.
            if (!this.isStopped) {
                this.status = "DISCONNECTED";
                this.reconnectCount++;
                this.scheduleReconnect();
            }
            throw error;
        } finally {
            this.initInFlight = false;
        }
    }

    private clearReconnectTimer() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private scheduleReconnect() {
        this.clearReconnectTimer();
        const delay = Math.min(
            3000 * Math.pow(2, Math.max(0, this.reconnectCount - 1)),
            RECONNECT_BACKOFF_CAP_MS
        );
        logger.warn(
            "Instance",
            `Session ${this.sessionId} disconnected. Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectCount})...`
        );
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.isStopped) return;
            this.init().catch((e) => logger.error("Instance", `Reconnect failed for ${this.sessionId}`, e));
        }, delay);
    }

    private async initSocket() {
        const sessionData = await prisma.session.findUnique({
            where: { sessionId: this.sessionId },
            include: { botConfig: true }
        });
        if (!sessionData) {
            logger.warn("Instance", `Session ${this.sessionId} not found in DB, aborting init`);
            return;
        }
        this.config = sessionData?.config || {};
        const saveMessages = sessionData.saveMessages;
        this.saveMessages = saveMessages;
        const botConfig = (sessionData as any)?.botConfig;

        // Drop previous socket before opening a new one (avoids duplicate event handlers).
        try {
            this.socket?.ev?.removeAllListeners?.();
            this.socket?.end?.(undefined);
        } catch { /* ignore */ }
        this.socket = null;

        const { state, saveCreds } = await usePrismaAuthState(this.sessionId);
        const version = await resolveWaWebVersion();

        // Baileys skips waiting for RECENT history when accountSyncCounter > 0 (reconnect).
        // If this session has gone stale (no DB messages for a while), reset the counter so
        // we re-enter the initial-sync wait and can receive a RECENT push when WhatsApp sends one.
        // A connector session stores no messages, so it has no history to catch up on.
        if (saveMessages) try {
            const latest = await prisma.message.findFirst({
                where: { sessionId: sessionData.id },
                orderBy: { timestamp: "desc" },
                select: { timestamp: true }
            });
            const staleMs = Date.now() - (latest?.timestamp?.getTime() ?? 0);
            const STALE_AFTER_MS = 2 * 60 * 60 * 1000; // 2h
            if (!latest || staleMs > STALE_AFTER_MS) {
                const prev = (state.creds as any).accountSyncCounter ?? 0;
                (state.creds as any).accountSyncCounter = 0;
                (state.creds as any).processedHistoryMessages = [];
                logger.warn(
                    "Instance",
                    `Session ${this.sessionId} message history stale (${latest ? `${Math.round(staleMs / 60000)}m` : "empty"}); reset accountSyncCounter ${prev}→0 to allow RECENT sync`
                );
                await saveCreds();
            }
        } catch (e) {
            logger.warn("Instance", "Failed to evaluate stale history for sync reset", e);
        }

        // Stopped while the steps above were running: opening a socket now would leave it orphaned.
        if (this.isStopped) return;

        this.socket = makeWASocket({
            ...(version ? { version } : {}),
            logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "error" }) as any,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: process.env.BAILEYS_LOG_LEVEL || "error" }) as any),
            },
            // Keep the same browser identity the sessions were paired with.
            // Changing this on an already-linked device causes immediate 405/disconnect loops.
            browser: ["Ubuntu", "Chrome", "20.0.04"],
            markOnlineOnConnect: botConfig?.alwaysOnline ?? true,
            // Connector sessions don't ask for old chats: the messages would be thrown away.
            // They keep Baileys' default sync, which still delivers the contact list.
            syncFullHistory: saveMessages,
            // Default Baileys skips FULL history sync; allow all types so catch-up can land.
            ...(saveMessages ? { shouldSyncHistoryMessage: () => true } : {}),
            getMessage: async (key) => {
                if (!key?.id) return undefined;
                if (!saveMessages) return this.sentCache.get(key.id);
                try {
                    const saved = await prisma.message.findFirst({
                        where: { sessionId: sessionData.id, keyId: key.id },
                        select: { content: true, type: true }
                    });
                    if (!saved?.content) return undefined;
                    return { conversation: saved.content };
                } catch {
                    return undefined;
                }
            },
        });

        // Attach Lekzo Baileys compatible helper methods
        const currentSocket = this.socket as any;
        currentSocket.newsletterId = async (url: string) => {
            const cleanUrl = url.trim();
            const inviteCode = cleanUrl.includes("/") ? cleanUrl.split("/").filter(Boolean).pop()! : cleanUrl;
            const meta = await currentSocket.newsletterMetadata("invite", inviteCode);
            return meta?.id || null;
        };
        currentSocket.checkWhatsApp = async (target: string) => {
            return await currentSocket.onWhatsApp(target);
        };

        // Apply Anti-Spam & Interactive Message Wrapper to sendMessage
        const originalSendMessage = this.socket.sendMessage.bind(this.socket);
        const sessionId = this.sessionId;
        const sock = this.socket;
        this.socket.sendMessage = async function (jid: string, rawContent: any, options?: any) {
            const content = await resolveOutgoingMedia(rawContent);
            await antispam.enqueue(sessionId, jid, content);
            if (isInteractiveContent(content)) {
                const interactiveMsg = await handleInteractiveMessageDispatch(sock, jid, content, options);
                if (interactiveMsg) {
                    return interactiveMsg;
                }
            }
            return originalSendMessage(jid, content, options);
        } as any;

        if (!saveMessages) {
            // Remember what this session sent, so a recipient's resend request can be answered
            const cache = this.sentCache;
            const wrappedSend = this.socket.sendMessage.bind(this.socket) as any;
            this.socket.sendMessage = async function (jid: string, content: any, options?: any) {
                const sent = await wrappedSend(jid, content, options);
                if (sent?.key?.id && sent.message) {
                    cache.set(sent.key.id, sent.message);
                    if (cache.size > SENT_CACHE_MAX) {
                        cache.delete(cache.keys().next().value as string);
                    }
                }
                return sent;
            } as any;
        }

        // Bind Store for DB Sync
        bindSessionStore(this.socket, this.sessionId, this.io);

        // Bind Contact Sync
        bindContactSync(this.socket, this.sessionId);

        this.socket.ev.on("creds.update", saveCreds);

        this.socket.ev.on("connection.update", async (update) => {
            await this.handleConnectionUpdate(update);
        });
    }

    async handleConnectionUpdate(update: Partial<ConnectionState>) {
        const { connection, lastDisconnect, qr } = update;

        try {
            if (qr) {
                if (this.isStopped) return;
                // Reset reconnect count on new QR (user is re-scanning)
                this.reconnectCount = 0;
                this.qr = qr;
                this.status = "SCAN_QR";

                this.io?.to(this.sessionId).emit("connection.update", { status: this.status, qr });

                await prisma.session.update({
                    where: { sessionId: this.sessionId },
                    data: { qr, status: "SCAN_QR" }
                });
            }

            if (connection === "close") {
                const code = (lastDisconnect?.error as any)?.output?.statusCode;
                const isLoggedOut = code === DisconnectReason.loggedOut;

                if (isLoggedOut) {
                    // Logged out: stop permanently, remove from memory
                    this.status = "LOGGED_OUT";
                    this.socket = null;
                    this.config = {};
                    this.io?.to(this.sessionId).emit("connection.update", { status: "LOGGED_OUT", qr: null });

                    logger.info("Instance", `Session ${this.sessionId} logged out. Deleting credentials...`);
                    try {
                        await prisma.$transaction([
                            prisma.session.update({
                                where: { sessionId: this.sessionId },
                                data: { status: "LOGGED_OUT", qr: null }
                            }),
                            prisma.authState.deleteMany({
                                where: { sessionId: this.sessionId }
                            })
                        ]);
                    } catch (e) { /* ignore */ }
                    logger.success("Instance", `Session ${this.sessionId} credentials deleted.`);

                    // Remove from memory manager
                    this.onRemovedFromManager?.();
                    return;
                }

                if (this.isStopped) {
                    // Explicitly stopped: preserve creds for restart
                    this.status = "STOPPED";
                    this.socket = null;
                    this.reconnectCount = 0;
                    this.io?.to(this.sessionId).emit("connection.update", { status: "STOPPED", qr: null });

                    await prisma.session.update({
                        where: { sessionId: this.sessionId },
                        data: { status: "STOPPED", qr: null }
                    }).catch(() => {});
                    logger.warn("Instance", `Session ${this.sessionId} stopped. Credentials preserved.`);

                    // Remove from memory manager
                    const { waManager } = require("./manager");
                    waManager.removeInstance(this.sessionId);
                    return;
                }

                // Unexpected disconnect: keep retrying with backoff.
                // Permanent STOP after 3 flaps was dropping sessions for days and
                // creating irreversible WhatsApp history gaps on linked devices.
                this.reconnectCount++;
                this.status = "DISCONNECTED";
                this.io?.to(this.sessionId).emit("connection.update", { status: "DISCONNECTED", qr: null });
                await prisma.session.update({
                    where: { sessionId: this.sessionId },
                    data: { status: "DISCONNECTED", qr: null }
                }).catch(() => {});
                this.scheduleReconnect();
            }

            if (connection === "open") {
                // Connected — reset reconnect count
                this.clearReconnectTimer();
                this.reconnectCount = 0;
                this.isStopped = false;
                this.status = "CONNECTED";
                this.qr = null;
                this.startTime = new Date();

                this.io?.to(this.sessionId).emit("connection.update", { status: "CONNECTED", qr: null });

                try {
                    await syncGroups(this.socket as WASocket, this.sessionId);
                } catch (e) {
                    logger.error("Instance", "Group sync failed:", e);
                }

                bindAutoReply(this.socket as WASocket, this.sessionId);
                bindPpGuard(this.socket as WASocket, this.sessionId);

                await prisma.session.update({
                    where: { sessionId: this.sessionId },
                    data: { status: "CONNECTED", qr: null }
                });

                logger.success("Instance", `Session ${this.sessionId} connected and synced successfully`);

                // On-demand / full-history catch-up when the DB is behind the phone.
                if (this.saveMessages) {
                    this.backfillStaleChats().catch((e) =>
                        logger.warn("Instance", `Stale chat backfill failed for ${this.sessionId}`, e)
                    );
                }
            }
        } catch (error: any) {
            if (error.code === 'P2025') {
                logger.warn("Instance", `Session ${this.sessionId} record not found during update. Stopping.`);
                this.socket?.end(undefined);
                this.socket = null;
            } else {
                logger.error("Instance", "Error in handleConnectionUpdate:", error);
            }
        }
    }

    async requestPairingCode(phoneNumber: string) {
        if (!this.socket) {
            throw new Error("Socket not initialized");
        }

        try {
            const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
            if (!cleanNumber) throw new Error("Invalid phone number");

            const code = await this.socket.requestPairingCode(cleanNumber);
            this.pairingCode = code;
            this.status = "SCAN_QR";

            this.io?.to(this.sessionId).emit("connection.update", {
                status: this.status,
                qr: this.qr,
                pairingCode: code
            });

            return code;
        } catch (error) {
            logger.error("Instance", "Pairing code error:", error);
            throw error;
        }
    }

    /**
     * Ask WhatsApp to catch the linked device up when DB history is stale.
     * 1) resync app-state collections
     * 2) FULL_HISTORY_SYNC_ON_DEMAND (needs phone online + history sharing allowed)
     * 3) per-chat HISTORY_SYNC_ON_DEMAND using millisecond cursors
     */
    private async backfillStaleChats() {
        const sock = this.socket as any;
        if (!sock) return;

        const session = await prisma.session.findUnique({
            where: { sessionId: this.sessionId },
            select: { id: true }
        });
        if (!session) return;

        try {
            if (typeof sock.resyncAppState === "function") {
                logger.info("Instance", `Resyncing app state for ${this.sessionId}`);
                await sock.resyncAppState(
                    ["critical_block", "critical_unblock_low", "regular_high", "regular_low", "regular"],
                    false
                );
            }
        } catch (e) {
            logger.warn("Instance", `resyncAppState failed for ${this.sessionId}`, e);
        }

        try {
            if (typeof sock.sendPeerDataOperationMessage === "function") {
                const requestId = `fullhist-${this.sessionId}-${Date.now()}`;
                logger.info("Instance", `Requesting FULL_HISTORY_SYNC_ON_DEMAND for ${this.sessionId} (${requestId})`);
                await sock.sendPeerDataOperationMessage({
                    peerDataOperationRequestType: 6, // FULL_HISTORY_SYNC_ON_DEMAND
                    fullHistorySyncOnDemandRequest: {
                        requestMetadata: { requestId },
                        historySyncConfig: {
                            fullSyncDaysLimit: 3,
                            recentSyncDaysLimit: 3,
                            supportGroupHistory: true,
                            onDemandReady: true,
                            completeOnDemandReady: true
                        }
                    }
                });
            }
        } catch (e) {
            logger.warn("Instance", `FULL_HISTORY_SYNC_ON_DEMAND failed for ${this.sessionId}`, e);
        }

        if (typeof sock.fetchMessageHistory !== "function") return;

        const staleBefore = new Date(Date.now() - 60 * 60 * 1000);
        const recentRows = await prisma.$queryRawUnsafe<Array<{ remoteJid: string; max_ts: Date }>>(`
            SELECT remoteJid, MAX(timestamp) AS max_ts
            FROM Message
            WHERE sessionId = ?
              AND remoteJid LIKE '%@s.whatsapp.net'
            GROUP BY remoteJid
            HAVING MAX(timestamp) < ?
            ORDER BY max_ts DESC
            LIMIT 25
        `, session.id, staleBefore);

        const staleChats: Array<{ remoteJid: string; keyId: string; timestamp: Date; fromMe: boolean }> = [];
        for (const row of recentRows) {
            const msg = await prisma.message.findFirst({
                where: { sessionId: session.id, remoteJid: row.remoteJid, timestamp: row.max_ts },
                select: { remoteJid: true, keyId: true, timestamp: true, fromMe: true }
            });
            if (msg) staleChats.push(msg);
        }

        if (!staleChats.length) {
            logger.info("Instance", `No stale private chats to backfill for ${this.sessionId}`);
            return;
        }

        logger.info("Instance", `Requesting on-demand history for ${staleChats.length} stale chat(s) in ${this.sessionId}`);
        for (const chat of staleChats) {
            try {
                // Field is oldestMsgTimestampMs — pass milliseconds, not seconds.
                const tsMs = new Date(chat.timestamp).getTime();
                await sock.fetchMessageHistory(
                    50,
                    { remoteJid: chat.remoteJid, id: chat.keyId, fromMe: !!chat.fromMe },
                    tsMs
                );
                // Also try LID alias when known (phone often keys on-demand by LID).
                const contact = await prisma.contact.findFirst({
                    where: { sessionId: session.id, jid: chat.remoteJid },
                    select: { lid: true }
                });
                if (contact?.lid) {
                    await sock.fetchMessageHistory(
                        50,
                        { remoteJid: contact.lid, id: chat.keyId, fromMe: !!chat.fromMe },
                        tsMs
                    );
                }
                await new Promise((r) => setTimeout(r, 500));
            } catch (e) {
                logger.warn("Instance", `fetchMessageHistory failed for ${chat.remoteJid}`, e);
            }
        }
    }

    /** Clean shutdown without triggering reconnect */
    async shutdown() {
        this.isStopped = true;
        this.clearReconnectTimer();
        try {
            this.socket?.ev?.removeAllListeners?.();
            this.socket?.end?.(undefined);
        } catch { /* ignore */ }
        this.socket = null;
        this.reconnectCount = 0;
        this.sentCache.clear();
    }
}
