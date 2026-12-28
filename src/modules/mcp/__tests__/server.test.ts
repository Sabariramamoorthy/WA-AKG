import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, McpToolError, toChatJid, type WhatsAppGateway } from "../server";

type Call = { method: string; args: unknown };

/** A gateway that records calls and never touches WhatsApp or the database. */
function fakeGateway(overrides: Partial<WhatsAppGateway> = {}) {
    const calls: Call[] = [];
    const record = (method: string) => async (args?: unknown) => {
        calls.push({ method, args });
        return { ok: true };
    };
    const gateway: WhatsAppGateway = {
        getStatus: record("getStatus"),
        listChats: record("listChats"),
        readMessages: record("readMessages"),
        searchMessages: record("searchMessages"),
        searchContacts: record("searchContacts"),
        listGroups: record("listGroups"),
        checkNumber: record("checkNumber"),
        sendText: record("sendText"),
        sendMedia: record("sendMedia"),
        ...overrides
    };
    return { gateway, calls };
}

async function connect(gateway: WhatsAppGateway, options?: { readOnly?: boolean }) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await createMcpServer(gateway, options).connect(serverSide);
    await client.connect(clientSide);
    return client;
}

const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0].text;

describe("toChatJid", () => {
    it("accepts JIDs and international phone numbers", () => {
        assert.equal(toChatJid("+62 812-3456-7890"), "6281234567890@s.whatsapp.net");
        assert.equal(toChatJid("6281234567890@c.us"), "6281234567890@s.whatsapp.net");
        assert.equal(toChatJid("120363041234567890@g.us"), "120363041234567890@g.us");
        assert.equal(toChatJid("100429287395370@lid"), "100429287395370@lid");
    });

    it("rejects local numbers, names, status broadcasts and unknown domains", () => {
        for (const bad of ["081234567890", "Budi", "", "status@broadcast", "1@example.com", "1@g.us@g.us"]) {
            assert.throws(() => toChatJid(bad), McpToolError, bad);
        }
    });
});

describe("MCP server", () => {
    it("marks reading and sending tools differently", async () => {
        const { tools } = await (await connect(fakeGateway().gateway)).listTools();
        const sending = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
        assert.deepEqual(sending, ["send_message", "send_media"]);
        assert.equal(tools.length, 9);
    });

    it("cannot send in read-only mode", async () => {
        const { gateway, calls } = fakeGateway();
        const client = await connect(gateway, { readOnly: true });
        const { tools } = await client.listTools();
        assert.equal(tools.length, 7);
        assert.ok(tools.every((t) => t.annotations?.readOnlyHint));

        const result = await client.callTool({ name: "send_message", arguments: { chat: "6281234567890", text: "hi" } });
        assert.equal(result.isError, true);
        assert.deepEqual(calls, []);
    });

    it("normalizes the recipient before sending", async () => {
        const { gateway, calls } = fakeGateway();
        const client = await connect(gateway);
        await client.callTool({ name: "send_message", arguments: { chat: "+62 812 3456 7890", text: "hi" } });
        assert.deepEqual(calls, [{ method: "sendText", args: { jid: "6281234567890@s.whatsapp.net", text: "hi" } }]);
    });

    it("sends nothing when the input is invalid", async () => {
        const { gateway, calls } = fakeGateway();
        const client = await connect(gateway);
        const image = { chat: "6281234567890", type: "image" };
        const bad = [
            { name: "send_message", arguments: { chat: "Budi", text: "hi" } },
            { name: "send_message", arguments: { chat: "6281234567890", text: "  " } },
            { name: "send_media", arguments: { ...image, url: "file:///app/.env" } },
            { name: "send_media", arguments: { ...image, url: "/app/.env" } },
            { name: "send_media", arguments: { ...image, url: "http://example.com/a.png" } }
        ];
        for (const call of bad) assert.equal((await client.callTool(call)).isError, true, JSON.stringify(call));
        assert.deepEqual(calls, []);
    });

    it("shows expected errors and hides internal ones", async () => {
        const known = await connect(fakeGateway({ getStatus: async () => { throw new McpToolError("not connected"); } }).gateway);
        assert.equal(textOf(await known.callTool({ name: "get_session_status" })), "not connected");

        const unknown = await connect(fakeGateway({ getStatus: async () => { throw new Error("mysql://root:pw@db"); } }).gateway);
        const result = await unknown.callTool({ name: "get_session_status" });
        assert.equal(result.isError, true);
        assert.doesNotMatch(textOf(result), /mysql/);
    });
});
