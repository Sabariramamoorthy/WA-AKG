import type { MessageStatus } from "@prisma/client";

/** Baileys' WebMessageInfo.Status codes: ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED. */
const STATUS_BY_CODE: MessageStatus[] = ["FAILED", "PENDING", "SENT", "DELIVERED", "READ", "READ"];

/** Returns null when the update carries no status, for example when a message is edited. */
export function toMessageStatus(code: number | null | undefined): MessageStatus | null {
    return code === null || code === undefined ? null : STATUS_BY_CODE[code] ?? null;
}

const PROGRESS: MessageStatus[] = ["PENDING", "SENT", "DELIVERED", "READ"];

/** The statuses that may change to `next`. Receipts can arrive late, so a status never moves backwards. */
export function statusesBefore(next: MessageStatus): MessageStatus[] {
    return next === "FAILED" ? ["PENDING"] : PROGRESS.slice(0, PROGRESS.indexOf(next));
}
