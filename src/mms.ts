import { execFile } from 'node:child_process';

/** One MMS as printed by `phone-mms list --json` (~/projects/scripts/phone-mms). */
export interface MmsItem {
  id: number;
  epoch: number; // seconds
  box: string; // in | out | outbox | draft
  from: string[];
  to: string[];
  text: string;
  media: { part: number; ct: string; name: string; path: string | null }[];
}

export interface MmsResult {
  items: MmsItem[];
  /** Empty when the read worked. Otherwise a line saying MMS could NOT be read, so an empty
   *  MMS list is never mistaken for "no MMS" (the 2026-12-06 failure: Hannah's latest text was an
   *  MMS and the thread showed an older SMS as her last message). */
  note: string;
}

export function readMms(phone: string, limit: number): Promise<MmsResult> {
  // phone-mms keeps only the digits, so a text sender ID ("AB12345") would read a different, numeric thread.
  if (/\p{L}/u.test(phone)) {
    return Promise.resolve({ items: [], note: '⚠️ MMS NOT READ: the sender ID has letters.' });
  }
  const bin = process.env.PHONE_MMS_BIN || 'phone-mms';
  const timeout = Number(process.env.PHONE_MMS_TIMEOUT_MS || 60000);
  return new Promise((resolve) => {
    execFile(
      bin,
      ['list', '--phone', phone, '--limit', String(limit), '--fetch-recent', '3', '--json'],
      { timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const why = (stderr || err.message || '').trim().split('\n').pop() || 'unknown error';
          resolve({
            items: [],
            note: `⚠️ MMS NOT READ (picture/group messages may be missing from this thread): ${why}`,
          });
          return;
        }
        try {
          resolve({ items: JSON.parse(stdout) as MmsItem[], note: '' });
        } catch (e: any) {
          resolve({ items: [], note: `⚠️ MMS NOT READ: bad phone-mms output (${e.message})` });
        }
      },
    );
  });
}

const FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** "12-05 10:02" in Central. */
export function fmtCentral(ms: number): string {
  const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}
