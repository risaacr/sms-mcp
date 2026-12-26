import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['', 'not json', 'null'])('a 200 with the body %j is still an accepted send', async (body) => {
  for (const name of ['SMS_GATEWAY_URL', 'SMS_GATEWAY_USER', 'SMS_GATEWAY_PASS']) vi.stubEnv(name, 'x');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
  const { sendViaGateway } = await import('./gateway.js');
  await expect(sendViaGateway('+12025550123', 'Test')).resolves.toEqual({});
});
