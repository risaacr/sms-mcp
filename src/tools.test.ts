import { beforeEach, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Tool = (args: Record<string, unknown>) => Promise<{
  content: { text: string }[];
  isError?: boolean;
}>;

const { tools, send, db, sql } = vi.hoisted(() => {
  const sql = vi.fn();
  return {
    tools: new Map<string, Tool>(),
    send: vi.fn(),
    db: {
      getPool: () => ({ connect: async () => ({ query: sql, release: vi.fn() }) }),
      queryOne: vi.fn(),
      query: vi.fn(),
      execute: vi.fn(),
      shutdown: vi.fn(),
    },
    sql,
  };
});
vi.mock('@versedhand/common', () => db);
vi.mock('./gateway.js', () => ({ sendViaGateway: send }));
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    tool(name: string, _description: string, _schema: unknown, handler: Tool) {
      tools.set(name, handler);
    }
    async connect() {}
  },
}));
import './index.js';

const phone = '+12025550123';
const approved = { phone, message: 'Test message', user_approved: true };
beforeEach(() => {
  vi.resetAllMocks();
  send.mockResolvedValue({ id: 'sample-42' });
  sql.mockResolvedValue({ rows: [] });
  db.queryOne.mockResolvedValue({ name: 'Test contact' });
});

it.each(['recording', 'lookup'])('keeps gateway acceptance after %s failure', async (failure) => {
  (failure === 'recording' ? sql : db.queryOne).mockRejectedValueOnce(new Error('offline'));
  const reply = await tools.get('send_sms')!(approved);
  expect(send).toHaveBeenCalledTimes(1);
  expect(reply.isError).toBeFalsy();
  const text = reply.content[0].text;
  expect(text).toMatch(/^Sent .*sample-42/s);
  if (failure === 'recording') {
    expect(text).toMatch(/was sent.*not recorded.*do not resend/is);
  } else {
    expect(text).toContain(phone);
    expect(text).not.toMatch(/not recorded/i);
  }
});

it.each([new DOMException('timeout', 'TimeoutError'), new TypeError('fetch failed')])(
  'warns against retrying an uncertain POST after %s', async (error) => {
    send.mockRejectedValueOnce(error);
    const reply = await tools.get('send_sms')!(approved);
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/outcome.*unknown.*do not resend.*check/is);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sql).not.toHaveBeenCalled();
  },
);

it.each([401, 400, 404, 429])('says Not sent when the gateway refuses with %i', async (status) => {
  send.mockRejectedValueOnce(new Error(`Gateway error: ${status} Refused`));
  const reply = await tools.get('send_sms')!(approved);
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toContain('Not sent');
  expect(reply.content[0].text).not.toMatch(/unknown|do not resend/i);
  expect(sql).not.toHaveBeenCalled();
});

it.each([500, 502, 504])('keeps the outcome unknown on a gateway %i', async (status) => {
  send.mockRejectedValueOnce(new Error(`Gateway error: ${status} Bad`));
  const reply = await tools.get('send_sms')!(approved);
  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toMatch(/outcome unknown.*do not resend/is);
  expect(reply.content[0].text).not.toContain('Not sent');
});

it.each(['insert', 'fill webhook row'])('stores dispatch time before an in-flight reply on %s', async (path) => {
  const dispatch = new Date('2026-07-02T04:02:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: dispatch });
  try {
    send.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-07-02T04:02:02Z'));
      return { id: 'sample-42' };
    });
    if (path === 'fill webhook row') sql.mockResolvedValue({ rows: [{ id: 7, message: null }] });
    await tools.get('send_sms')!(approved);
    if (path === 'insert') {
      expect(sql).toHaveBeenCalledWith(
        expect.stringMatching(/INSERT INTO sms_messages.*message, received_at, source.*\$3, \$4, 'phone'/s),
        ['sample-42', phone, approved.message, dispatch],
      );
    } else {
      expect(sql).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE sms_messages.*received_at = LEAST\(received_at, \$3\)/s),
        [7, approved.message, dispatch],
      );
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['+112345', '12345'],
  ['+1123456', '123456'],
  ['+11234', '+11234'],
  ['+11234567', '+11234567'],
  ['+11234x', '+11234x'],
  ['12345', '12345'],
  [phone, phone],
])('uses one stored number for reading and marking %s without redirecting sends', async (input, stored) => {
  db.query.mockResolvedValue([]);
  await tools.get('get_thread')!({ phone: input, limit: 10, include_mms: false });
  expect(db.query).toHaveBeenCalledWith(expect.any(String), [stored, 10]);
  expect(db.queryOne).toHaveBeenCalledWith(expect.any(String), [stored]);
  await tools.get('mark_read')!({ phone: input });
  expect(db.execute).toHaveBeenCalledWith(expect.any(String), [stored]);
  await tools.get('send_sms')!({ ...approved, phone: input });
  expect(send).toHaveBeenCalledWith(input, approved.message);
  // The sent text is stored under the same number the thread is read by.
  expect(sql).toHaveBeenCalledWith(
    expect.stringMatching(/INSERT INTO sms_messages/),
    ['sample-42', stored, approved.message, expect.any(Date)],
  );
});

it.each(['get_conversations', 'get_unread', 'get_thread'])('%s labels Central time across midnight', async (tool) => {
  const instant = '2026-07-02T04:02:00Z';
  db.query.mockResolvedValue([{
    contact_name: 'Test contact', sender: 'Test contact', truly_new_count: 1,
    last_activity: instant, received_at: instant, message: 'Reply', direction: 'incoming',
  }]);
  const reply = await tools.get(tool)!({ phone, include_mms: false, limit: 10 });
  const text = reply.content[0].text;
  expect.soft(text).toContain('07-01 23:02');
  expect(text.split('\n')[0]).toContain('(times Central)');
});

it('a row that already has the body still gets the earlier time and the short-code key', async () => {
  sql.mockResolvedValue({ rows: [{ id: 9, message: 'Test message' }] });
  await tools.get('send_sms')!(approved);
  expect(sql).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE sms_messages.*LEAST\(received_at.*phone_number = regexp_replace/s),
    [9, approved.message, expect.any(Date)],
  );
});

it('get_thread shows MMS status and group authors for the stored short code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mms-box-'));
  const bin = join(dir, 'fake');
  const item = (id: number, box: string) =>
    ({ id, epoch: 1796486521 + id, box, from: [], to: [], text: 'x', media: [] });
  const args = join(dir, 'args');
  const group = ['12345', phone];
  const items = [
    item(1, 'draft'), item(2, 'outbox'),
    { ...item(3, 'in'), from: ['2025550199'], to: group },
    { ...item(4, 'in'), to: group },
    { ...item(5, 'in'), from: ['12345'], to: [phone] },
    { ...item(6, 'out'), to: group },
    { ...item(7, 'in'), from: ['+12025550188'] },
  ];
  writeFileSync(bin, `#!/bin/sh\necho "$@" > ${args}\necho '${JSON.stringify(items)}'\n`);
  chmodSync(bin, 0o755);
  vi.stubEnv('PHONE_MMS_BIN', bin);
  db.query.mockResolvedValue([]);
  const reply = await tools.get('get_thread')!({ phone: '+112345', limit: 10, include_mms: true });
  vi.unstubAllEnvs();
  const text = reply.content[0].text;
  expect(text).toContain('[draft, not sent]');
  expect(text).toContain('[queued, not sent]');
  expect(text).toContain('[MMS #3] [group, from 2025550199] x');
  expect(text).toContain('[MMS #4] [group, from unknown] x');
  expect(text).toContain('[MMS #5] x');
  expect(text).toContain('[MMS #6] x');
  expect(text).toContain('[MMS #7] [group, from +12025550188] x');
  expect(readFileSync(args, 'utf8')).toContain('--phone 12345 ');
});
