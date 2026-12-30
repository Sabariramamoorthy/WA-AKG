import { prisma } from "@/lib/prisma";
import { WhatsAppInstance } from "./instance";
import { Server } from "socket.io";
import { initScheduler } from "@/lib/cron";
import { logger } from "@/lib/logger";

export class WhatsAppManager {
    private static instance: WhatsAppManager;
    private sessions: Map<string, WhatsAppInstance> = new Map();
    public io: Server | null = null;
    private healthTimer: ReturnType<typeof setInterval> | null = null;
    /** sessionId → last watchdog restart attempt (ms) */
    private lastStaleRestartAt = new Map<string, number>();

    private constructor() {
        initScheduler();
    }

    public static getInstance(): WhatsAppManager {
        if (!WhatsAppManager.instance) {
            WhatsAppManager.instance = new WhatsAppManager();
        }
        return WhatsAppManager.instance;
    }

    setup(io: Server) {
        this.io = io;
        this.startIngestHealthWatchdog();
    }

    /**
     * Keep linked sessions alive and surface zombie "CONNECTED but not ingesting"
     * states. WhatsApp will not always backfill missed days — but we can stop
     * auto-stopping after brief flaps, and nudge a restart when ingest freezes.
     */
    private startIngestHealthWatchdog() {
        if (this.healthTimer) return;
        const INTERVAL_MS = 5 * 60 * 1000;
        const STALE_INGEST_MS = 6 * 60 * 60 * 1000;
        const RESTART_COOLDOWN_MS = 6 * 60 * 60 * 1000;

        this.healthTimer = setInterval(() => {
            this.checkIngestHealth(STALE_INGEST_MS, RESTART_COOLDOWN_MS).catch((e) =>
                logger.warn("Manager", "Ingest health check failed", e)
            );
        }, INTERVAL_MS);

        // First pass shortly after boot
        setTimeout(() => {
            this.checkIngestHealth(STALE_INGEST_MS, RESTART_COOLDOWN_MS).catch(() => {});
        }, 90_000);
    }

    private async checkIngestHealth(staleIngestMs: number, restartCooldownMs: number) {
        const rows = await prisma.session.findMany({
            where: { status: { in: ["CONNECTED", "DISCONNECTED"] } },
            select: { id: true, sessionId: true, status: true, userId: true, saveMessages: true }
        });

        for (const row of rows) {
            const live = this.sessions.get(row.sessionId);

            // Unexpectedly missing from memory while DB says it should be up → start it
            if (!live && row.status === "DISCONNECTED") {
                const authCount = await prisma.authState.count({ where: { sessionId: row.sessionId } });
                if (authCount === 0) continue;
                logger.warn("Manager", `Session ${row.sessionId} is DISCONNECTED and not in memory — auto-starting`);
                try {
                    await this.startSession(row.sessionId);
                } catch (e) {
                    logger.error("Manager", `Auto-start failed for ${row.sessionId}`, e);
                }
                continue;
            }

            if (!live || live.status !== "CONNECTED") continue;

            // Connector sessions store no messages, so there is no ingest to measure
            if (!row.saveMessages) continue;

            const latest = await prisma.message.findFirst({
                where: { sessionId: row.id },
                orderBy: { timestamp: "desc" },
                select: { timestamp: true }
            });
            const ageMs = Date.now() - (latest?.timestamp?.getTime() ?? 0);
            if (!latest || ageMs < staleIngestMs) continue;

            const lastTry = this.lastStaleRestartAt.get(row.sessionId) ?? 0;
            if (Date.now() - lastTry < restartCooldownMs) {
                logger.warn(
                    "Manager",
                    `Session ${row.sessionId} ingest stale (${Math.round(ageMs / 3600000)}h) — cooldown active`
                );
                continue;
            }

            this.lastStaleRestartAt.set(row.sessionId, Date.now());
            logger.warn(
                "Manager",
                `Session ${row.sessionId} CONNECTED but ingest stale (${Math.round(ageMs / 3600000)}h) — restarting to recover`
            );
            try {
                await this.restartSession(row.sessionId);
            } catch (e) {
                logger.error("Manager", `Stale-ingest restart failed for ${row.sessionId}`, e);
            }
        }
    }

    async loadSessions() {
        if (!this.io) throw new Error("Socket.IO not initialized in WhatsAppManager");
        const sessions = await prisma.session.findMany({
            where: {
                // STOPPED means a user turned the session off; keep it off across restarts
                status: { notIn: ["LOGGED_OUT", "STOPPED"] }
            },
            select: { sessionId: true, userId: true, status: true }
        });

        let started = 0;
        for (const session of sessions) {
            // Only auto-init sessions that were CONNECTED before (have auth creds)
            const authCount = await prisma.authState.count({
                where: { sessionId: session.sessionId }
            });
            if (authCount === 0) {
                // No credentials — session was created but never connected
                // Set to STOPPED so it doesn't spam reconnect
                await prisma.session.update({
                    where: { sessionId: session.sessionId },
                    data: { status: "STOPPED" }
                }).catch(() => {});
                continue;
            }

            const instance = new WhatsAppInstance(session.sessionId, session.userId, this.io);
            instance.onRemovedFromManager = () => this.removeInstance(session.sessionId);
            this.sessions.set(session.sessionId, instance);
            try {
                await instance.init();
            } catch (e) {
                // The instance retries by itself; keep loading the others
                logger.error("Manager", `Session ${session.sessionId} failed to start`, e);
            }
            started++;
        }
        logger.success("Manager", `Loaded ${started} sessions (${sessions.length - started} idle skipped).`);
    }

    async createSession(userId: string, name: string, customSessionId?: string, saveMessages: boolean = true) {
        if (!this.io && (global as any).io) {
            this.io = (global as any).io;
        }

        if (!this.io) {
            logger.error("Manager", "Socket.IO not initialized in WhatsAppManager");
            throw new Error("Socket.IO not initialized");
        }

        const sessionId = customSessionId || Math.random().toString(36).substring(7);

        const session = await prisma.session.create({
            data: {
                userId,
                name,
                sessionId,
                status: "STOPPED", // Default: stopped, user must click Start
                saveMessages,
                botConfig: {
                    create: {
                        enabled: true,
                        botMode: "OWNER",
                        autoReplyMode: "ALL"
                    }
                }
            }
        });

        // Don't init socket — user clicks Start manually
        logger.info("Manager", `Session ${sessionId} created (STOPPED). User must click Start to connect.`);
        return session;
    }

    public getInstance(sessionId: string) {
        return this.sessions.get(sessionId);
    }

    /** Remove instance from memory manager (cleanup after stop/logout) */
    public removeInstance(sessionId: string) {
        const inst = this.sessions.get(sessionId);
        if (inst) {
            logger.info("Manager", `Removing session ${sessionId} from memory.`);
            this.sessions.delete(sessionId);
        }
    }

    async deleteSession(sessionId: string) {
        const instance = this.sessions.get(sessionId);
        if (instance) {
            await instance.shutdown();
            this.sessions.delete(sessionId);
        }
        await prisma.session.delete({ where: { sessionId } });
    }

    async stopSession(sessionId: string) {
        const instance = this.sessions.get(sessionId);
        if (instance) {
            await instance.shutdown();
            instance.status = "STOPPED";
            this.io?.to(sessionId).emit("connection.update", { status: "STOPPED", qr: null });
            await prisma.session.update({
                where: { sessionId },
                data: { status: "STOPPED" }
            }).catch(() => {});
            // Remove from memory immediately
            this.sessions.delete(sessionId);
        }
    }

    async startSession(sessionId: string) {
        // If already running, do nothing
        const existingInstance = this.sessions.get(sessionId);
        if (existingInstance && existingInstance.status === "CONNECTED") {
            return;
        }

        const session = await prisma.session.findUnique({ where: { sessionId } });
        if (!session) throw new Error("Session not found");

        // Create fresh instance
        let instance = this.sessions.get(sessionId);
        if (!instance) {
            instance = new WhatsAppInstance(sessionId, session.userId, this.io!);
            instance.onRemovedFromManager = () => this.removeInstance(sessionId);
            this.sessions.set(sessionId, instance);
        } else {
            // Reset stopped flag for retry
            instance.isStopped = false;
        }

        // The session should be running from here on, also after a server restart
        await prisma.session.updateMany({
            where: { sessionId, status: "STOPPED" },
            data: { status: "DISCONNECTED" }
        });

        await instance.init();
    }

    async restartSession(sessionId: string) {
        await this.stopSession(sessionId);
        await new Promise(resolve => setTimeout(resolve, 1000));
        await this.startSession(sessionId);
    }

    async requestPairingCode(sessionId: string, phoneNumber: string) {
        const instance = this.sessions.get(sessionId);
        if (!instance) throw new Error("Instance not found or not running");
        return await instance.requestPairingCode(phoneNumber);
    }
}

const globalForWhatsapp = global as unknown as { waManager: WhatsAppManager };

export const waManager = globalForWhatsapp.waManager || WhatsAppManager.getInstance();

globalForWhatsapp.waManager = waManager;
