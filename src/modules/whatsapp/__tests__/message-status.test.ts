import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { proto } from "@whiskeysockets/baileys";
import { statusesBefore, toMessageStatus } from "../message-status";

describe("message status", () => {
    it("matches the codes Baileys uses", () => {
        const { ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED } = proto.WebMessageInfo.Status;
        assert.deepEqual(
            [ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED].map(toMessageStatus),
            ["FAILED", "PENDING", "SENT", "DELIVERED", "READ", "READ"]
        );
    });

    it("ignores updates without a known status", () => {
        for (const code of [undefined, null, 99]) assert.equal(toMessageStatus(code), null);
    });

    it("never moves backwards", () => {
        assert.deepEqual(statusesBefore("READ"), ["PENDING", "SENT", "DELIVERED"]);
        assert.deepEqual(statusesBefore("SENT"), ["PENDING"]);
        assert.deepEqual(statusesBefore("PENDING"), []);
        assert.deepEqual(statusesBefore("FAILED"), ["PENDING"]);
    });
});
