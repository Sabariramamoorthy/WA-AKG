import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveOutgoingMedia } from "../outgoing-media";

const bytes = Buffer.from("downloaded");

describe("resolveOutgoingMedia", () => {
    it("refuses server files and internal addresses", async () => {
        const bad = ["/app/.env", "C:\\app\\.env", "file:///app/.env", "http://127.0.0.1/x", "http://169.254.169.254/latest", ["/app/.env"]];
        for (const url of bad) await assert.rejects(resolveOutgoingMedia({ image: { url } }), /SSRF Prevention/, String(url));
    });

    it("replaces media URLs at any depth, without changing the input", async () => {
        const seen: string[] = [];
        const fetcher = async (url: string) => { seen.push(url); return bytes; };
        const input = {
            interactiveMessage: { thumbnail: "https://a.test/1", header: { document: { url: "https://a.test/2" } } },
            albumMessage: [{ image: { url: "https://a.test/3" }, caption: "c" }]
        };
        const copy = structuredClone(input);
        assert.deepEqual(await resolveOutgoingMedia(input, fetcher), {
            interactiveMessage: { thumbnail: bytes, header: { document: bytes } },
            albumMessage: [{ image: bytes, caption: "c" }]
        });
        assert.deepEqual(seen.sort(), ["https://a.test/1", "https://a.test/2", "https://a.test/3"]);
        assert.deepEqual(input, copy);
    });

    it("leaves everything else alone", async () => {
        const fetcher = async () => assert.fail("must not fetch");
        const content = {
            text: "see https://a.test", image: bytes, audio: { url: "data:audio/ogg;base64,AAAA" },
            buttons: [{ name: "cta_url", url: "https://a.test" }],
            contextInfo: { externalAdReply: { thumbnail: "AAAA", sourceUrl: "https://a.test" } }
        };
        const result = await resolveOutgoingMedia(content, fetcher);
        assert.deepEqual(result, content);
        assert.equal(result.image, bytes);
    });
});
