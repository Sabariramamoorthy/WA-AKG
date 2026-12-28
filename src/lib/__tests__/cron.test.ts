import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

let due: any[] = [];
let updates: any[] = [];
let sent: string[] = [];
let status = "CONNECTED";
let sendMessage: (jid: string) => Promise<void> = async () => {};

// Both modules reuse these globals instead of creating real clients.
Object.assign(globalThis, {
    prisma: {
        scheduledMessage: {
            findMany: async () => due,
            update: async ({ where, data }: any) => { updates.push([where.id, data]); }
        },
        systemConfig: { findUnique: async () => ({ timezone: "Asia/Kolkata" }) }
    },
    waManager: {
        getInstance: () => ({ status, socket: { sendMessage: async (jid: string) => { sent.push(jid); await sendMessage(jid); } } })
    }
});

const message = (id: string, extra = {}) => ({
    id, jid: id, content: "hi", mediaUrl: null, mediaType: null, cronExpression: null, session: { sessionId: "s" }, ...extra
});

describe("scheduler", async () => {
    const { nextOccurrence, sendDueMessages } = await import("../cron");

    beforeEach(() => {
        due = []; updates = []; sent = []; status = "CONNECTED"; sendMessage = async () => {};
    });

    it("does not send a message again while it is still being sent", async () => {
        due = [message("a"), message("b")];
        let release = () => {};
        sendMessage = () => new Promise<void>((resolve) => { release = resolve; });
        const first = sendDueMessages();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await sendDueMessages();
        assert.deepEqual(sent, ["a"]);
        sendMessage = async () => {};
        release();
        await first;
        assert.deepEqual(sent, ["a", "b"]);
        assert.deepEqual(updates, [["a", { status: "SENT" }], ["b", { status: "SENT" }]]);
    });

    it("keeps messages pending while the session is offline", async () => {
        due = [message("a")];
        status = "DISCONNECTED";
        await sendDueMessages();
        assert.deepEqual([sent, updates], [[], []]);
    });

    it("fails an invalid recurrence instead of sending it every minute", async () => {
        due = [message("a", { cronExpression: "nonsense" })];
        await sendDueMessages();
        assert.deepEqual(sent, []);
        assert.deepEqual(updates, [["a", { status: "FAILED" }]]);
    });

    it("calculates recurrences in the given timezone", () => {
        const from = new Date("2026-01-01T00:00:00Z");
        assert.equal(nextOccurrence("0 9 * * *", "Asia/Kolkata", from).toISOString(), "2026-01-01T03:30:00.000Z");
        assert.equal(nextOccurrence("0 9 * * *", "Asia/Jakarta", from).toISOString(), "2026-01-01T02:00:00.000Z");
    });
});
