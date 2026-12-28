# MCP: connect Claude Code to WhatsApp

WA-AKG has a built-in [MCP](https://modelcontextprotocol.io) server, so Claude Code (or any MCP client that supports Streamable HTTP and custom headers) can read and send messages through a linked WhatsApp session.

```
POST {BASE_URL}/api/mcp/{sessionId}
x-api-key: {your API key}
```

Each URL gives access to **one** session. The API key must belong to the session's owner, a user the session is shared with, or a `SUPERADMIN`.

## Connect Claude Code

1. Copy the **session ID** from the Sessions page of the dashboard. The session must be connected.
2. Create an **API key** in the dashboard. It works for every session its user can access, so keep it private.
3. Add the server:

```bash
claude mcp add --transport http whatsapp https://your-domain.com/api/mcp/YOUR_SESSION_ID --header "x-api-key: YOUR_API_KEY"
```

4. Run `claude mcp list` to check the connection, then ask, for example, "What are my latest WhatsApp chats?"

For several WhatsApp accounts, add one server per session with different names, such as `whatsapp-sales` and `whatsapp-support`.

To share the setup in a project's `.mcp.json`, keep the key in an environment variable:

```json
{
  "mcpServers": {
    "whatsapp": {
      "type": "http",
      "url": "https://your-domain.com/api/mcp/YOUR_SESSION_ID",
      "headers": { "x-api-key": "${WA_AKG_API_KEY}" }
    }
  }
}
```

Use HTTPS for any server that is not on your own machine; the API key is sent with every request.

## Tools

| Tool | What it does |
| :--- | :--- |
| `get_session_status` | Connection status and linked account |
| `list_chats` | Recent chats with their last message |
| `read_messages` | Messages from one chat |
| `search_messages` | Text search in all chats or one |
| `search_contacts` | Find a contact by name or number |
| `list_groups` | Known groups |
| `check_number` | Whether a number is on WhatsApp |
| `send_message` | Send text, optionally as a reply |
| `send_media` | Send an image, video, audio file or document from a public HTTPS URL |

Reading tools use the messages stored in the WA-AKG database, so they work while the session is offline but only cover what has been synced. Sending and `check_number` need a connected session.

## Read-only access

Add `?readonly=true` to the URL to leave out `send_message` and `send_media`:

```
https://your-domain.com/api/mcp/YOUR_SESSION_ID?readonly=true
```

## Safety

Anyone can send you a WhatsApp message, including one written to trick an AI assistant into leaking data or messaging other people. The server tells the client to treat messages as data, but that is not a guarantee. Keep Claude Code's approval prompt on for `send_message` and `send_media`, or use read-only access when you do not need to send.

`readonly` limits which tools the assistant gets. It does not limit the API key, which still has full access to the REST API.

## Troubleshooting

| Response | Cause |
| :--- | :--- |
| `401` | The `x-api-key` header is missing or wrong |
| `403` | The key's user cannot access this session |
| `404` | No session has this ID |
| "session is not connected" | Start the session or scan its QR code in the dashboard |
