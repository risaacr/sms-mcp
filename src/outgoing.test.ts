import { describe, it, expect, beforeAll, afterAll } from 'vitest';

// Real SQL on a throwaway Postgres only: `npm run test:live-local`. Never set SMS_MCP_THROWAWAY_DB by hand with
// LIFEDB_* pointing at LifeDB.
const live = process.env.SMS_MCP_THROWAWAY_DB === '1' && process.env.LIFEDB_HOST === '127.0.0.1';

describe.skipIf(!live)('insertOutgoingSms against the gateway webhook', () => {
  let gateway: any; // the other writer: its own connection from the pool
  let q: typeof import('./queries.js');
  let shutdown: () => Promise<void>;
  const rows = async (id: string): Promise<any[]> =>
    (await gateway.query('SELECT message, raw_payload FROM sms_messages WHERE message_id = $1', [id])).rows;
  // What context-api's /webhook/sms does for a bodyless sms:sent: lock, look, insert.
  const webhookLock = (id: string) =>
    gateway.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sms:${id}`]);
  const webhookInsert = (id: string) =>
    gateway.query(
      `INSERT INTO sms_messages (message_id, direction, phone_number, message, raw_payload)
       VALUES ($1, 'outgoing', '+16150000000', NULL, '{"event":"sms:sent"}')`,
      [id],
    );

  beforeAll(async () => {
    const common = await import('@versedhand/common');
    gateway = await common.getPool().connect();
    shutdown = common.shutdown;
    q = await import('./queries.js');
  });
  afterAll(async () => {
    gateway.release();
    await shutdown();
  });

  it('inserts when no row exists', async () => {
    expect(await q.insertOutgoingSms('a1', '+16150000000', 'hello')).toBe('inserted');
    expect((await rows('a1')).map((r) => r.message)).toEqual(['hello']);
  });

  it('webhook row first: one row, with the body filled in', async () => {
    await webhookInsert('a2');
    expect(await q.insertOutgoingSms('a2', '+16150000000', 'hello')).toBe('filled');
    const got = await rows('a2');
    expect(got.map((r) => r.message)).toEqual(['hello']);
    expect(got[0].raw_payload).not.toBeNull();
  });

  it('webhook still in its transaction: waits for it, then fills its row', async () => {
    await gateway.query('BEGIN');
    await webhookLock('a3');
    let done = false;
    const ours = q.insertOutgoingSms('a3', '+16150000000', 'hello').then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    await webhookInsert('a3');
    await gateway.query('COMMIT');
    expect(await ours).toBe('filled');
    expect((await rows('a3')).map((r) => r.message)).toEqual(['hello']);
  });

  it('a row that has a body is left alone', async () => {
    await q.insertOutgoingSms('a4', '+16150000000', 'first');
    expect(await q.insertOutgoingSms('a4', '+16150000000', 'second')).toBe('already-recorded');
    expect((await rows('a4')).map((r) => r.message)).toEqual(['first']);
  });

  it('a webhook row under "+1" short code moves to the read key and takes the earlier time', async () => {
    const dispatch = new Date('2026-07-02T04:02:00Z');
    await gateway.query(
      `INSERT INTO sms_messages (message_id, direction, phone_number, message, received_at)
       VALUES ('a5', 'outgoing', '+112345', 'already here', $1)`,
      [new Date('2026-07-02T04:02:07Z')],
    );
    expect(await q.insertOutgoingSms('a5', '+112345', 'hello', dispatch)).toBe('already-recorded');
    const got = await gateway.query(
      `SELECT phone_number, message, received_at FROM sms_messages WHERE message_id = 'a5'`,
    );
    expect(got.rows).toEqual([{ phone_number: '12345', message: 'already here', received_at: dispatch }]);
  });

  it('two sends with no gateway id are both stored', async () => {
    await q.insertOutgoingSms(undefined, '+16150000000', 'one');
    await q.insertOutgoingSms(undefined, '+16150000000', 'two');
    expect((await rows('unknown')).map((r) => r.message).sort()).toEqual(['one', 'two']);
  });
});
