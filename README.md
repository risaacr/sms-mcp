# SMS MCP Server

MCP server for sending/receiving SMS via phone gateway + LifeDB.

## Contents

| File | Purpose |
|------|---------|
| `src/index.ts` | The server and its tools |
| `src/gateway.ts` | Phone gateway calls |
| `src/mms.ts` | Picture and group messages, read by `phone-mms` |
| `src/queries.ts` | Database reads and writes |

## Tools

| Tool | Description |
|------|-------------|
| `send_sms` | Send SMS + record in DB (captures message content) |
| `get_conversations` | List active conversations with unread counts |
| `get_thread` | Get a contact's thread with sender labels on incoming group MMS |
| `mark_read` | Mark conversation as read |
| `get_unread` | Get unread incoming messages (read horizon model) |

An incoming group MMS can appear in a contact's thread
even when someone else wrote it. `get_thread` shows the sender beside the
message ID, for example `[MMS #3] [group, from 2025550199]`. If the phone
supplies no sender, the label reads `[from unknown]`, with `group, ` in front
when the phone lists two or more recipients.

## Tests

`npm test -- src/tools.test.ts` runs the tools with fake phone and database responses.

## Architecture

```
Claude → MCP Server → SMS Gateway (phone:8080) → Carrier SMS
                   ↓
                LifeDB (records message with content)
```

The phone's SMS Gateway webhook (`sms:sent`) doesn't include message content.
This MCP server captures content at send time by inserting directly to DB.

## Setup

The shared package must stand beside this folder (`../common`, built). `phone-mms` must be on the PATH for picture messages.

```bash
(cd ../common && npm ci && npm run build)
npm ci && npm run build   # makes dist/index.js
```

The server reads its settings from the environment; the names are in `src/gateway.ts` and in `../common`.

## MCP Config

Add to `.mcp.json`:

```json
{
  "sms": {
    "command": "node",
    "args": ["/path/to/sms-mcp/dist/index.js"]
  }
}
```

## Related

- `/life/infra/sms-infrastructure.md` - Full SMS architecture
- `/projects/lifedb/` - LifeDB MCP server
- SMS Gateway app on phone (port 8080)
