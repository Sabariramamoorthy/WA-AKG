import { NextRequest, NextResponse } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { canAccessSession, validateApiKey } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { createWhatsAppGateway } from "@/modules/mcp/gateway";
import { createMcpServer } from "@/modules/mcp/server";

export const dynamic = "force-dynamic";

function rpcError(status: number, message: string, headers?: HeadersInit) {
    return NextResponse.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status, headers });
}

/**
 * MCP endpoint (Streamable HTTP, stateless) for one WhatsApp session.
 * Only API keys are accepted, never the dashboard cookie, so other websites cannot use a logged-in browser.
 * `?readonly=true` leaves out the tools that send messages.
 */
export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ sessionId: string }> }
) {
    const user = await validateApiKey(request);
    if (!user) return rpcError(401, "A valid x-api-key header is required");

    const { sessionId } = await params;
    if (!(await canAccessSession(user.id, user.role, sessionId))) {
        return rpcError(403, "This API key cannot access this session");
    }

    const session = await prisma.session.findUnique({
        where: { sessionId },
        select: { id: true, sessionId: true, name: true, status: true }
    });
    if (!session) return rpcError(404, "Session not found");

    const readOnlyParam = request.nextUrl.searchParams.get("readonly");
    const readOnly = readOnlyParam !== null && readOnlyParam !== "false";

    const server = createMcpServer(createWhatsAppGateway(session), { readOnly });
    const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
    });
    await server.connect(transport);
    return transport.handleRequest(request);
}

/** Stateless server: there is no event stream to open and no MCP session to end. */
function methodNotAllowed() {
    return rpcError(405, "Method not allowed", { Allow: "POST" });
}

export { methodNotAllowed as GET, methodNotAllowed as DELETE };
