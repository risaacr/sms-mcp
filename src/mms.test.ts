import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mms-test-'));
});

async function load(bin: string) {
  process.env.PHONE_MMS_BIN = bin; // read at call time by readMms
  return import('./mms.js');
}

describe('fmtCentral', () => {
  it('formats in Central, not UTC', async () => {
    const { fmtCentral } = await import('./mms.js');
    // 2026-12-05 16:02 UTC = 10:02 CST
    expect(fmtCentral(Date.UTC(2026, 11, 5, 16, 2))).toBe('12-05 10:02');
  });
});

describe('readMms', () => {
  it('returns items when phone-mms succeeds', async () => {
    const bin = join(dir, 'ok');
    writeFileSync(
      bin,
      `#!/bin/sh\necho '[{"id":2476,"epoch":1796486521,"box":"in","from":["6153104747"],"to":[],"text":"hi","media":[]}]'\n`,
    );
    chmodSync(bin, 0o755);
    const { readMms } = await load(bin);
    const r = await readMms('+16153104747', 5);
    expect(r.note).toBe('');
    expect(r.items[0].id).toBe(2476);
  });

  it('does not read another thread for a sender ID with letters', async () => {
    const { readMms } = await load(join(dir, 'ok'));
    const r = await readMms('AB12345', 5);
    expect(r.items).toEqual([]);
    expect(r.note).toContain('MMS NOT READ');
  });

  it('says MMS NOT READ when phone-mms cannot look (never a silent empty)', async () => {
    const bin = join(dir, 'fail');
    writeFileSync(bin, `#!/bin/sh\necho 'COULD NOT LOOK: adb rc=1' >&2\nexit 3\n`);
    chmodSync(bin, 0o755);
    const { readMms } = await load(bin);
    const r = await readMms('+16153104747', 5);
    expect(r.items).toEqual([]);
    expect(r.note).toContain('MMS NOT READ');
    expect(r.note).toContain('COULD NOT LOOK');
  });
});
