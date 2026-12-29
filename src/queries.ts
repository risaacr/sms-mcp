import { getPool, query, queryOne, execute } from '@versedhand/common';

export async function getConversations() {
  return query(`
    WITH last_outgoing AS (
      SELECT phone_number, MAX(received_at) as last_sent_at
      FROM sms_messages WHERE direction = 'outgoing'
      GROUP BY phone_number
    ),
    conversation_stats AS (
      SELECT
        s.phone_number,
        MAX(s.received_at) as last_activity,
        COUNT(*) FILTER (
          WHERE s.direction = 'incoming' AND s.read_at IS NULL
        ) as unread_count,
        COUNT(*) FILTER (
          WHERE s.direction = 'incoming'
          AND s.read_at IS NULL
          AND (lo.last_sent_at IS NULL OR s.received_at > lo.last_sent_at)
        ) as truly_new_count
      FROM sms_messages s
      LEFT JOIN last_outgoing lo ON s.phone_number = lo.phone_number
      WHERE s.read_at IS NULL
      GROUP BY s.phone_number
    )
    SELECT
      cs.phone_number,
      COALESCE(c.name, cs.phone_number) as contact_name,
      cs.last_activity,
      cs.unread_count,
      cs.truly_new_count
    FROM conversation_stats cs
    LEFT JOIN contacts c ON cs.phone_number = c.phone_number
    WHERE cs.unread_count > 0 OR cs.truly_new_count > 0
    ORDER BY cs.last_activity DESC
  `);
}

export function storedPhone(phone: string): string {
  return /^\+1\d{5,6}$/.test(phone) ? phone.slice(2) : phone;
}

export async function getThread(phone: string, limit: number = 50) {
  return query(
    `SELECT direction, message, received_at, read_at
     FROM sms_messages
     WHERE phone_number = $1
     ORDER BY received_at DESC
     LIMIT $2`,
    [storedPhone(phone), limit],
  );
}

export async function getUnread(limit: number = 30) {
  return query(
    `WITH last_outgoing AS (
       SELECT phone_number, MAX(received_at) as last_sent_at
       FROM sms_messages WHERE direction = 'outgoing'
       GROUP BY phone_number
     )
     SELECT
       COALESCE(c.name, s.phone_number) as sender,
       s.phone_number,
       s.message,
       s.received_at
     FROM sms_messages s
     LEFT JOIN contacts c ON s.phone_number = c.phone_number
     LEFT JOIN last_outgoing lo ON s.phone_number = lo.phone_number
     WHERE s.direction = 'incoming'
       AND s.read_at IS NULL
       AND (lo.last_sent_at IS NULL OR s.received_at > lo.last_sent_at)
     ORDER BY s.received_at DESC
     LIMIT $1`,
    [limit],
  );
}

export async function markRead(phone: string) {
  return execute(
    `UPDATE sms_messages
     SET read_at = NOW(), status = 'read'
     WHERE phone_number = $1 AND read_at IS NULL`,
    [storedPhone(phone)],
  );
}

export async function getContactName(phone: string): Promise<string> {
  const row = await queryOne(
    'SELECT name FROM contacts WHERE phone_number = $1',
    [storedPhone(phone)],
  );
  return row?.name ?? phone;
}

/**
 * Record a sent text once, whichever writer gets there first.
 *
 * The gateway also reports the send through context-api's /webhook/sms as a BODYLESS `sms:sent` event with the
 * same message id. That route skips its row when ours exists; on 2026-12-05 its row landed 7 s before ours and a
 * plain INSERT here stored the text twice (383K5wkASLOkSzCNNuPSI). So: take the same per-message advisory lock
 * the route takes (context-api app.py, key 'sms:'||id), and when its row is already there, put the body into it.
 * The lock is its own statement because, under READ COMMITTED, only a LATER statement sees what the other writer
 * committed while we waited.
 */
export async function insertOutgoingSms(
  messageId: string | undefined,
  phone: string,
  message: string,
  dispatchedAt: Date = new Date(),
): Promise<'inserted' | 'filled' | 'already-recorded'> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    if (messageId) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sms:${messageId}`]);
      const existing = await client.query(
        `SELECT id, message FROM sms_messages
         WHERE message_id = $1 AND direction = 'outgoing' ORDER BY id LIMIT 1`,
        [messageId],
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        // Keep a body that is there; take the earlier time, so a reply that landed during the send stays
        // unread; put a "+1" short code under the key the reads use.
        await client.query(
          `UPDATE sms_messages
           SET message = COALESCE(NULLIF(message, ''), $2), received_at = LEAST(received_at, $3),
               phone_number = regexp_replace(phone_number, '^\\+1([0-9]{5,6})$', '\\1')
           WHERE id = $1`,
          [row.id, message, dispatchedAt],
        );
        await client.query('COMMIT');
        return row.message ? 'already-recorded' : 'filled';
      }
    }
    // No id from the gateway: nothing to match on, so always store the text.
    await client.query(
      `INSERT INTO sms_messages
       (message_id, direction, phone_number, message, received_at, source)
       VALUES ($1, 'outgoing', $2, $3, $4, 'phone')`,
      [messageId ?? 'unknown', storedPhone(phone), message, dispatchedAt],
    );
    await client.query('COMMIT');
    return 'inserted';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
