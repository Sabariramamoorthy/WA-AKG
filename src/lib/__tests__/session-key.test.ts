import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    generateSessionApiKey,
    globalWebhookOwnerId,
    hashSessionApiKey,
    sessionKeyAllowsRequest,
    sessionKeyRole,
    sessionKeyScope
} from "../session-access";

describe("session API keys", () => {
    it("generates distinct prefixed keys and hashes them stably", () => {
        const a = generateSessionApiKey();
        const b = generateSessionApiKey();
        assert.ok(a.startsWith("was_"));
        assert.notEqual(a, b);
        assert.equal(hashSessionApiKey(a), hashSessionApiKey(a));
        assert.notEqual(hashSessionApiKey(a), hashSessionApiKey(b));
        assert.ok(!hashSessionApiKey(a).includes(a));
    });

    it("carries the session in the role and leaves normal roles alone", () => {
        assert.equal(sessionKeyScope(sessionKeyRole("db123")), "db123");
        for (const role of ["SUPERADMIN", "STAFF", "USER", "", undefined, null]) {
            assert.equal(sessionKeyScope(role), null);
        }
    });

    it("hides the account's global webhooks from a session key", () => {
        assert.equal(globalWebhookOwnerId({ id: "u1", role: "USER" }), "u1");
        assert.notEqual(globalWebhookOwnerId({ id: "u1", role: sessionKeyRole("db123") }), "u1");
    });

    it("allows its own session's endpoints", () => {
        const allowed: Array<[string, string]> = [
            ["GET", "/api/sessions/shop-1"],
            ["GET", "/api/sessions/shop-1/qr"],
            ["POST", "/api/sessions/shop-1/start"],
            ["POST", "/api/sessions/shop-1/stop"],
            ["POST", "/api/sessions/shop-1/logout"],
            ["PATCH", "/api/sessions/shop-1/settings"],
            ["POST", "/api/messages/shop-1/628123@s.whatsapp.net/send"],
            ["GET", "/api/webhooks/shop-1"],
            ["POST", "/api/mcp/shop-1"],
            ["GET", "/api/system/monitor/shop-1"],
            ["GET", "/api/media/shop-1-ABC123.jpg"]
        ];
        for (const [method, path] of allowed) {
            assert.equal(sessionKeyAllowsRequest(method, path, "shop-1"), true, `${method} ${path}`);
        }
    });

    it("refuses other sessions and account-level endpoints", () => {
        const refused: Array<[string, string]> = [
            ["GET", "/api/sessions"],
            ["POST", "/api/sessions"],
            ["GET", "/api/sessions/shop-2"],
            ["POST", "/api/sessions/shop-2/start"],
            ["POST", "/api/messages/shop-2/628123@s.whatsapp.net/send"],
            ["GET", "/api/sessions/shop-10"],
            ["GET", "/api/sessions/shop-1%2F..%2Fshop-2"],
            ["GET", "/api/sessions/%E0%A4%A"],
            ["GET", "/api/users"],
            ["GET", "/api/user/api-key"],
            ["GET", "/api/settings/system"],
            ["GET", "/api/system/monitor"],
            ["GET", "/api/system/check-updates"],
            ["GET", "/api/notifications"],
            ["GET", "/api/media"],
            ["DELETE", "/api/media/shop-1-ABC123.jpg"],
            ["GET", "/dashboard/sessions/shop-1"]
        ];
        for (const [method, path] of refused) {
            assert.equal(sessionKeyAllowsRequest(method, path, "shop-1"), false, `${method} ${path}`);
        }
    });

    it("keeps sharing, deleting and re-keying with the owner", () => {
        assert.equal(sessionKeyAllowsRequest("GET", "/api/sessions/shop-1/access", "shop-1"), false);
        assert.equal(sessionKeyAllowsRequest("POST", "/api/sessions/shop-1/api-key", "shop-1"), false);
        assert.equal(sessionKeyAllowsRequest("DELETE", "/api/sessions/shop-1/settings", "shop-1"), false);
    });
});
