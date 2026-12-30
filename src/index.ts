#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { shutdown } from '@versedhand/common';
import { sendViaGateway } from './gateway.js';
import { readMms, fmtCentral } from './mms.js';
import {
  getConversations,
  getThread,
  getUnread,
  markRead,
  getContactName,
  insertOutgoingSms,
  storedPhone,
} from './queries.js';

const server = new McpServer({
  name: 'sms',
  version: '1.0.0',
});

// --- send_sms ---
server.tool(
  'send_sms',
  `Send an SMS message. Sends via phone gateway AND records in database.

IMPORTANT: Requires user_approved=true. You MUST show the user the exact
message text and recipient, and get explicit approval ("send it", "yes",
"approved") BEFORE calling this tool. Feedback on a draft is NOT approval.`,
  {
    phone: z.string().describe('Phone number (+1XXXXXXXXXX format)'),
    message: z.string().describe('Message text to send'),
    user_approved: z
      .boolean()
      .describe('User has seen and explicitly approved this exact message'),
  },
  async ({ phone, message, user_approved }) => {
    if (!user_approved) {
      return {
        content: [
          {
            type: 'text',
            text: "BLOCKED: user_approved must be true. Show the user the exact message and recipient, get explicit approval ('send it', 'yes', 'approved'), then call again with user_approved=true.",
          },
        ],
      };
    }

    try {
      const dispatchedAt = new Date();
      const result = await sendViaGateway(phone, message);
      const messageId = result.id ?? 'unknown';
      const [record, contact] = await Promise.allSettled([
        insertOutgoingSms(result.id, phone, message, dispatchedAt),
        getContactName(phone),
      ]);
      const contactName = contact.status === 'fulfilled' ? contact.value : phone;
      const warning = record.status === 'rejected'
        ? '\nWarning: The text WAS sent but was not recorded. Do not resend.'
        : '';
      const preview =
        message.length > 50 ? message.slice(0, 50) + '...' : message;

      return {
        content: [
          {
            type: 'text',
            text: `Sent to ${contactName}: "${preview}"\nMessage ID: ${messageId}${warning}`,
          },
        ],
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // A 4xx is the gateway refusing the request, so nothing was sent. Anything else (timeout, 5xx,
      // broken connection) may have left the phone.
      const text = /^Gateway error: 4\d\d\b/.test(reason)
        ? `Error: ${reason}. Not sent: the gateway refused the request.`
        : `Error: ${reason}. Send outcome unknown. Do not resend without checking the phone.`;
      return {
        content: [{ type: 'text', text }],
        isError: true,
      };
    }
  },
);

// --- get_conversations ---
server.tool(
  'get_conversations',
  'List active SMS conversations with unread counts.',
  {},
  async () => {
    try {
      const rows = await getConversations();
      if (rows.length === 0) {
        return {
          content: [{ type: 'text', text: 'No unread conversations.' }],
        };
      }

      const lines = ['# Active Conversations (times Central)\n'];
      for (const row of rows) {
        const last = row.last_activity
          ? fmtCentral(new Date(row.last_activity).getTime())
          : '?';
        lines.push(
          `- **${row.contact_name}**: ${row.truly_new_count} new | last: ${last}`,
        );
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  },
);

// --- get_thread ---
server.tool(
  'get_thread',
  'Get the conversation with a contact. Incoming group MMS show the sender or "unknown" if missing.',
  {
    phone: z.string().describe('Phone number (+1XXXXXXXXXX format)'),
    limit: z
      .number()
      .optional()
      .default(50)
      .describe('Max messages to return'),
    include_mms: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        'Also read MMS (picture/group messages) from the phone over adb; the SMS mirror holds none. ~10 s.',
      ),
  },
  async ({ phone, limit, include_mms }) => {
    try {
      const contactName = await getContactName(phone);
      const rows = await getThread(phone, limit);
      const mms = include_mms ? await readMms(storedPhone(phone), limit) : { items: [], note: '' };

      if (rows.length === 0 && mms.items.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `No messages with ${contactName}` + (mms.note ? `\n${mms.note}` : ''),
            },
          ],
        };
      }

      const entries: { t: number; line: string }[] = [];
      for (const row of rows) {
        const dir = row.direction === 'outgoing' ? '→' : '←';
        const t = row.received_at ? new Date(row.received_at).getTime() : 0;
        const msg =
          row.message ||
          (row.direction === 'outgoing'
            ? '(empty row)'
            : '(no content: likely a media message, see MMS lines)');
        const read = row.read_at ? '' : ' *';
        entries.push({ t, line: `${dir} [${t ? fmtCentral(t) : '?'}]${read} ${msg}` });
      }
      for (const m of mms.items) {
        // A draft or a queued item has not left the phone.
        const dir = ({ in: '←', out: '→', outbox: '[queued, not sent]', draft: '[draft, not sent]' } as
          Record<string, string>)[m.box] ?? '[unknown mailbox]';
        // The phone lists a group's recipients short or not at all, so another sender alone shows a group too.
        const from = m.from?.[0]?.trim();
        const same = (a: string, b: string) => {
          const n = (x: string) => /[a-z]/i.test(x) ? x.toLowerCase() : x.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
          return n(a) === n(b) || n(a) === n(b).replace(/^1/, '');   // a short code may be asked for as +1NNNNN
        };
        const author = m.box === 'in' && (m.to?.length > 1 || !from || !same(from, phone))
          ? ` [${m.to?.length > 1 || from ? 'group, ' : ''}from ${from || 'unknown'}]`
          : '';
        let line = `${dir} [${fmtCentral(m.epoch * 1000)}] [MMS #${m.id}]${author} ${m.text || '(no text)'}`;
        for (const media of m.media) {
          line += `\n    [${media.ct}] ${media.path ?? `not fetched: phone-mms fetch ${m.id}`}`;
        }
        entries.push({ t: m.epoch * 1000, line });
      }
      entries.sort((a, b) => a.t - b.t);
      const kept = entries.slice(-limit);

      const lines = [`# Thread with ${contactName} (times Central)\n`, ...kept.map((e) => e.line)];
      lines.push('\n* = unread (SMS only)');
      if (mms.note) lines.push(mms.note);

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  },
);

// --- mark_read ---
server.tool(
  'mark_read',
  'Mark all messages in a conversation as read.',
  {
    phone: z.string().describe('Phone number (+1XXXXXXXXXX format)'),
  },
  async ({ phone }) => {
    try {
      await markRead(phone);
      const contactName = await getContactName(phone);
      return {
        content: [
          {
            type: 'text',
            text: `Marked conversation with ${contactName} as read.`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  },
);

// --- get_unread ---
server.tool(
  'get_unread',
  `Get unread incoming messages across all conversations.
Uses the "read horizon" model - replying marks prior messages as seen.`,
  {
    limit: z
      .number()
      .optional()
      .default(30)
      .describe('Max messages to return'),
  },
  async ({ limit }) => {
    try {
      const rows = await getUnread(limit);

      if (rows.length === 0) {
        return {
          content: [{ type: 'text', text: 'No unread messages.' }],
        };
      }

      const lines = ['# Unread Messages (times Central)\n'];
      let currentSender: string | null = null;

      for (const row of rows) {
        if (row.sender !== currentSender) {
          if (currentSender) lines.push('');
          lines.push(`**${row.sender}**`);
          currentSender = row.sender;
        }
        const time = row.received_at
          ? fmtCentral(new Date(row.received_at).getTime())
          : '?';
        const msg = row.message || '(no content)';
        lines.push(`  [${time}] ${msg}`);
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true,
      };
    }
  },
);

// --- Main ---
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[INFO][sms-mcp] Server started');
}

process.on('SIGINT', async () => {
  await shutdown();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await shutdown();
  process.exit(0);
});

main().catch((err) => {
  console.error('[ERROR][sms-mcp] Fatal:', err);
  process.exit(1);
});
