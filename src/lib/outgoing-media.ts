import { safeFetchBuffer } from "./security";

const MAX_BYTES = 100 * 1024 * 1024;

/** Content fields that Baileys loads from a URL, or from the local disk when the value is not a URL. */
const MEDIA_FIELDS = new Set(["image", "video", "audio", "document", "sticker", "ptv", "productImage", "jpegThumbnail", "thumbnail"]);

type FetchMedia = (url: string) => Promise<Buffer>;

const fetchMedia: FetchMedia = async (url) =>
    (await safeFetchBuffer(url, { allowHttp: true, maxBytes: MAX_BYTES, timeoutMs: 15000 })).buffer;

/**
 * Replaces every media URL in an outgoing message with its downloaded bytes.
 * Baileys treats anything that is not http(s) or data: as a file path, so without this
 * a caller could send files from the server, or make it request internal addresses.
 * The input is not modified.
 */
export async function resolveOutgoingMedia<T>(content: T, fetchBuffer: FetchMedia = fetchMedia): Promise<T> {
    const load = async (url: string) => (url.startsWith("data:") ? { url } : fetchBuffer(url));

    const visit = async (value: unknown, field?: string, parent?: string): Promise<unknown> => {
        const isMedia = field !== undefined && MEDIA_FIELDS.has(field);
        // Interactive messages and products take their thumbnail as a plain URL string.
        // In externalAdReply it is the image itself (base64), which is never fetched.
        if (field === "thumbnail" && parent !== "externalAdReply" && typeof value === "string" && value) return load(value);
        if (Array.isArray(value)) return Promise.all(value.map((item) => visit(item)));
        if (!value || typeof value !== "object") return value;
        if (isMedia && "url" in value) return load(String(value.url));

        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return value; // Buffers, streams, protobuf messages
        const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await visit(item, key, field)]));
        return Object.fromEntries(entries);
    };

    return (await visit(content)) as T;
}
