import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

process.env.ENCRYPTION_KEY = "current-key";
let stored: { value: unknown } | null = null;
let writes = 0;
let sessionLookups = 0;
let sessionQuery: any;

Object.assign(globalThis, {
    prisma: {
        authState: {
            findUnique: async () => stored,
            count: async () => 1,
            upsert: async () => { writes++; }
        },
        session: {
            findUnique: async () => { sessionLookups++; throw new Error("database is down"); },
            findMany: async (query: any) => {
                sessionQuery = query;
                return [{ sessionId: "one", userId: "u" }, { sessionId: "two", userId: "u" }];
            }
        }
    },
    waManager: {}
});

describe("session recovery", async () => {
    const { usePrismaAuthState: loadAuthState } = await import("../auth/usePrismaAuthState");
    const { encryptData } = await import("@/lib/crypto");
    const { WhatsAppInstance } = await import("../instance");
    const { WhatsAppManager } = await import("../manager");

    beforeEach(() => { stored = null; writes = 0; sessionLookups = 0; });

    it("refuses to replace a login it cannot decrypt", async () => {
        process.env.ENCRYPTION_KEY = "old-key";
        stored = { value: encryptData("{}") };
        process.env.ENCRYPTION_KEY = "current-key";
        await assert.rejects(loadAuthState("s"), /cannot be decrypted/);
        assert.equal(writes, 0);
    });

    it("loads a stored login and creates one only when none exists", async () => {
        stored = { value: encryptData(JSON.stringify({ registrationId: 42 })) };
        assert.equal((await loadAuthState("s")).state.creds.registrationId, 42);
        stored = null;
        assert.ok((await loadAuthState("s")).state.creds.noiseKey);
    });

    it("keeps retrying when a connection attempt fails, until stopped", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        try {
            const instance = new WhatsAppInstance("s", "u", null as any);
            await assert.rejects(instance.init(), /database is down/);
            for (const [delay, lookups] of [[3000, 2], [6000, 3]]) {
                mock.timers.tick(delay);
                await new Promise((resolve) => setImmediate(resolve));
                assert.equal(sessionLookups, lookups);
            }
            await instance.shutdown();
            mock.timers.tick(600_000);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(sessionLookups, 3);
        } finally {
            mock.timers.reset();
        }
    });

    it("loads every session at startup even if one fails, and skips stopped ones", async () => {
        const manager: any = Object.create(WhatsAppManager.prototype);
        Object.assign(manager, { sessions: new Map(), io: {} });
        await manager.loadSessions();
        assert.deepEqual([...manager.sessions.keys()], ["one", "two"]);
        assert.deepEqual(sessionQuery.where.status.notIn, ["LOGGED_OUT", "STOPPED"]);
        for (const instance of manager.sessions.values()) await instance.shutdown();
    });
});
