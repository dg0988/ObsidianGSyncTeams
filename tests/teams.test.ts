import { test } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { verifyActivation, verifyLicense, needsRefresh, readTrial, trialActive } from '../src/license';
import { findSharedDrive, listPermissions, addPermission } from '../src/drive-teams';
import { priceFor, MIN_USERS, MAX_USERS } from '../sales-worker/src/pricing.js';
import worker from '../sales-worker/src/index.js';
import GSyncTeamsPlugin from '../src/main';

const enc = (s: string) => new TextEncoder().encode(s);
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const kp = nacl.sign.keyPair();
const pk = b64u(kp.publicKey);
function signed(prefix: string, payload: object, keys = kp) {
  const p = b64u(enc(JSON.stringify(payload)));
  return `${prefix}${p}.${b64u(nacl.sign.detached(enc(p), keys.secretKey))}`;
}

// ---- license keys -----------------------------------------------------------

test('license keys carry the number of users; 2 devices per user', () => {
  const lic = verifyLicense(signed('GST-', { n: 'Acme', t: 'teams', i: '2026-11-16', id: 'L1', s: 10 }), pk);
  assert.deepEqual(lic, { name: 'Acme', tier: 'teams', issued: '2026-11-16', id: 'L1', users: 10, devices: 20 });
  assert.equal(verifyLicense(signed('GST-', { n: 'Old', t: 'teams', id: 'L0' }), pk)?.devices, 6, 'keys without a user count are 3 users');
  assert.equal(verifyLicense(signed('GST-', { n: 'x', t: 'pro', id: 'L2' }), pk), null, 'other products rejected');
  assert.equal(verifyLicense(signed('GST-', { n: 'x', t: 'teams', id: 'L3' }, nacl.sign.keyPair()), pk), null, 'other signers rejected');
  assert.equal(verifyLicense('nonsense', pk), null);
});

test('activations are bound to the license and this device, and expire', () => {
  const lic = verifyLicense(signed('GST-', { n: 'Acme', t: 'teams', id: 'L1', s: 3 }), pk)!;
  const now = Date.now();
  const token = signed('GSA-', { l: 'L1', d: 'device-aaaa', iat: now, e: now + 1000 });
  assert.ok(verifyActivation(token, lic, 'device-aaaa', now, pk));
  assert.equal(verifyActivation(token, lic, 'device-bbbb', now, pk), null, 'another device can\'t reuse it');
  assert.equal(verifyActivation(token, { ...lic, id: 'L9' }, 'device-aaaa', now, pk), null, 'another license can\'t reuse it');
  assert.equal(verifyActivation(token, lic, 'device-aaaa', now + 2000, pk), null, 'expired');
  assert.equal(verifyActivation(token.replace('GSA-', 'GST-'), lic, 'device-aaaa', now, pk), null);
  const a = verifyActivation(token, lic, 'device-aaaa', now, pk)!;
  assert.equal(needsRefresh(a, now), false);
  assert.equal(needsRefresh(a, now + 31 * 24 * 3600 * 1000), true);
});

// ---- pricing ----------------------------------------------------------------

test('pricing: 3 users $87 ($29 each), 30 users $750 ($25 each), lower per-user price as users grow', () => {
  assert.equal(priceFor(3), 87);
  assert.equal(priceFor(10), 279);
  assert.equal(priceFor(30), 750);
  assert.equal(priceFor(2), null);
  assert.equal(priceFor(31), null);
  assert.equal(priceFor(4.5), null);
  let last = Infinity;
  for (let n = MIN_USERS; n <= MAX_USERS; n++) {
    const per = priceFor(n)! / n;
    assert.ok(per <= last + 0.01, `per-user price never goes up (n=${n})`);
    assert.ok(per >= 25 - 0.01 && per <= 29 + 0.01, `per-user price stays between $25 and $29 (n=${n})`);
    assert.ok(priceFor(n)! > (priceFor(n - 1) ?? 0), `more users always costs more in total (n=${n})`);
    last = per;
  }
});

// ---- free trial -------------------------------------------------------------

test('trial tokens are bound to this device and end after their end date', () => {
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const token = signed('GTT-', { t: 'trial', d: 'device-aaaa', s: now, e: now + 14 * day });
  const t = readTrial(token, 'device-aaaa', pk)!;
  assert.deepEqual(t, { device: 'device-aaaa', startedAt: now, endsAt: now + 14 * day });
  assert.equal(trialActive(t, now + 13 * day), true);
  assert.equal(trialActive(t, now + 14 * day), false, 'ends after 14 days');
  assert.equal(trialActive(t, now - 2 * day), false, 'a clock set back before the start does not count');
  assert.equal(readTrial(token, 'device-bbbb', pk), null, 'another device can\'t reuse it');
  assert.equal(readTrial(signed('GTT-', { t: 'trial', d: 'device-aaaa', s: now, e: now + day }, nacl.sign.keyPair()), 'device-aaaa', pk), null, 'other signers rejected');
  assert.equal(readTrial(token.replace('GTT-', 'GSA-'), 'device-aaaa', pk), null);
  assert.equal(readTrial(signed('GTT-', { t: 'teams', d: 'device-aaaa', s: now, e: now + day }), 'device-aaaa', pk), null);
  assert.equal(readTrial(null, 'device-aaaa', pk), null);
});

/** An in-memory stand-in for the worker's KV namespace. */
function fakeKv() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k: string, type?: string) => (data.has(k) ? (type === 'json' ? JSON.parse(data.get(k)!) : data.get(k)) : null),
    put: async (k: string, v: string) => { data.set(k, v); },
  };
}

test('the server starts one 14-day trial per Google account and per device, and won\'t restart it', async () => {
  const env = { LICENSES: fakeKv(), LICENSE_PRIVATE_KEY: b64u(kp.secretKey) };
  const acctA = 'a'.repeat(64), acctB = 'b'.repeat(64);
  const call = async (body: object, ip = '1.1.1.1') => {
    const r = await worker.fetch(new Request('https://w/api/trial', { method: 'POST', headers: { 'cf-connecting-ip': ip }, body: JSON.stringify(body) }), env);
    return { status: r.status, data: await r.json() as any };
  };
  const realNow = Date.now;
  const t0 = realNow();
  const day = 24 * 3600 * 1000;
  try {
    Date.now = () => t0;
    const first = await call({ device: 'device-1111', account: acctA });
    assert.equal(first.status, 200);
    assert.equal(first.data.endsAt, t0 + 14 * day);
    assert.ok(readTrial(first.data.token, 'device-1111', pk), 'token verifies with the plugin\'s check');

    Date.now = () => t0 + 5 * day;
    const reinstalled = await call({ device: 'device-2222', account: acctA });
    assert.equal(reinstalled.data.endsAt, t0 + 14 * day, 'a new device id (reinstall, cleared data) on the same Google account keeps the first end date');
    const otherAccount = await call({ device: 'device-1111', account: acctB });
    assert.equal(otherAccount.data.endsAt, t0 + 14 * day, 'another Google account on the same device keeps the first end date');
    const fresh = await call({ device: 'device-3333', account: 'c'.repeat(64) });
    assert.equal(fresh.data.endsAt, t0 + 19 * day, 'a new account on a new device gets its own 14 days');

    Date.now = () => t0 + 14 * day;
    const ended = await call({ device: 'device-2222', account: acctA });
    assert.equal(ended.status, 403);
    assert.equal(ended.data.ended, true);
    assert.equal(ended.data.token, undefined);

    assert.equal((await call({ device: 'x', account: acctA })).status, 400, 'bad device id');
    assert.equal((await call({ device: 'device-4444', account: 'not-a-hash' })).status, 400, 'account must be a hash');
    for (let i = 0; i < 30; i++) await call({ device: 'device-5555', account: 'd'.repeat(64) }, '9.9.9.9');
    assert.equal((await call({ device: 'device-5555', account: 'd'.repeat(64) }, '9.9.9.9')).status, 429, 'rate limited per network');
  } finally {
    Date.now = realNow;
  }
});

// ---- Drive calls ------------------------------------------------------------

function fakeApi(responses: Record<string, unknown>) {
  const calls: { url: string; method?: string; body?: unknown }[] = [];
  const api = {
    version: 1,
    request: async (url: string, opts: { method?: string; body?: string } = {}) => {
      calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
      const key = Object.keys(responses).find((k) => url.includes(k));
      return { json: key ? responses[key] : {} } as any;
    },
    ensureFolderPath: async (p: string) => `id:${p}`,
    folderAccess: async () => ({ canEdit: true, inSharedDrive: true, canShare: true }),
    folders: () => [{ id: 'main', local: '', remote: 'Notes' }],
    registerTeams: () => () => {},
  };
  return { api, calls };
}

test('Shared Drive lookup needs an exact name match', async () => {
  const { api } = fakeApi({ '/drives?': { drives: [{ id: 'd1', name: 'Acme Docs' }, { id: 'd2', name: 'Acme' }] } });
  assert.equal(await findSharedDrive(api, 'Acme'), 'd2');
  await assert.rejects(findSharedDrive(api, 'Acm'), /not found/);
});

test('permission calls support Shared Drives and report inherited access', async () => {
  const { api, calls } = fakeApi({
    '/permissions?fields': { permissions: [
      { id: 'p1', type: 'user', role: 'writer', emailAddress: 'a@acme.com', permissionDetails: [{ inherited: true }] },
      { id: 'p2', type: 'user', role: 'reader', emailAddress: 'b@acme.com', permissionDetails: [{ inherited: false }] },
    ] },
  });
  const people = await listPermissions(api, 'folder 1');
  assert.deepEqual(people.map((p) => [p.id, p.inherited]), [['p1', true], ['p2', false]]);
  await addPermission(api, 'f1', 'c@acme.com', 'commenter', false);
  const add = calls[calls.length - 1];
  assert.equal(add.method, 'POST');
  assert.ok(add.url.includes('supportsAllDrives=true') && add.url.includes('sendNotificationEmail=false'));
  assert.deepEqual(add.body, { type: 'user', role: 'commenter', emailAddress: 'c@acme.com' });
  assert.ok(calls[0].url.includes('/files/folder%201/permissions'));
});

// ---- plugging into GSync ----------------------------------------------------

test('the add-on registers with GSync only when licensed and activated, and unregisters otherwise', async () => {
  const store = new Map<string, string>();
  (globalThis as any).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) }, setInterval: () => 0 };
  let registered: any = null;
  let unregistered = 0;
  const { api } = fakeApi({});
  api.registerTeams = ((ext: any) => { registered = ext; return () => { registered = null; unregistered++; }; }) as any;
  let gsync: any = { api };
  const app = { plugins: { getPlugin: (id: string) => (id === 'gsync' ? gsync : null) }, workspace: { onLayoutReady: () => {} } };
  const plugin = new GSyncTeamsPlugin(app as any, {} as any);

  assert.equal(plugin.connect(), 'unlicensed');
  assert.equal(registered, null);

  // Real keys are checked against the built-in public key; use a stub license for the rest.
  (plugin as any).license = () => ({ id: 'L1', name: 'Acme', users: 3, devices: 6, tier: 'teams', issued: '' });
  assert.equal(plugin.connect(), 'not-activated', 'a valid key alone is not enough');
  (plugin as any).activation = () => ({ licenseId: 'L1', device: 'd', issuedAt: Date.now(), expiresAt: Date.now() + 1e9 });
  assert.equal(plugin.connect(), 'ok');
  assert.ok(registered && typeof registered.resolveSharedDrive === 'function' && typeof registered.manageAccess === 'function');
  assert.equal(plugin.connect(), 'ok');
  assert.equal(unregistered, 0, 'connecting again does not re-register');

  gsync = { api: { ...api, version: 2 } };
  assert.equal(plugin.connect(), 'gsync-too-new');
  assert.equal(unregistered, 1);
  gsync = null;
  assert.equal(plugin.connect(), 'no-gsync');
  gsync = { api };
  assert.equal(plugin.connect(), 'ok', 'reconnects when GSync comes back');

  assert.ok(/^[a-f0-9]{32}$/.test(plugin.store.deviceId()));
  assert.equal(plugin.store.deviceId(), plugin.store.deviceId(), 'device id is stable');
});

test('the free trial turns the add-on on without a key, and off when it ends', async () => {
  const store = new Map<string, string>();
  (globalThis as any).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) }, setInterval: () => 0 };
  let registered: any = null;
  const { api, calls } = fakeApi({ '/about?': { user: { permissionId: '0123456789' } } });
  api.registerTeams = ((ext: any) => { registered = ext; return () => { registered = null; }; }) as any;
  const app = { plugins: { getPlugin: (id: string) => (id === 'gsync' ? { api } : null) }, workspace: { onLayoutReady: () => {} } };
  const plugin = new GSyncTeamsPlugin(app as any, {} as any);
  assert.equal(plugin.connect(), 'unlicensed');

  // Starting the trial sends only a hash of the Google account's Drive id, and the device id.
  let sent: any = null;
  const now = Date.now();
  (globalThis as any).requestUrlMock = async (o: any) => {
    sent = JSON.parse(o.body);
    return { status: 200, json: { token: 'GTT-stub', startedAt: now, endsAt: now + 1e9 } };
  };
  (plugin as any).trial = () => ({ device: plugin.store.deviceId(), startedAt: now, endsAt: now + 1e9 });
  await assert.rejects(plugin.startTrial(), /didn't check out/, 'a token the plugin can\'t verify is refused');
  assert.ok(calls.some((c) => c.url.includes('/about?')));
  assert.ok(/^[a-f0-9]{64}$/.test(sent.account) && !JSON.stringify(sent).includes('0123456789'), 'the Drive id itself is never sent');
  assert.equal(sent.device, plugin.store.deviceId());

  assert.equal(plugin.connect(), 'trial');
  assert.ok(registered, 'registered with GSync during the trial');
  assert.equal(plugin.isOn(), true);

  (plugin as any).trial = () => ({ device: plugin.store.deviceId(), startedAt: now - 2e9, endsAt: now - 1e9 });
  assert.equal(plugin.connect(), 'trial-ended');
  assert.equal(registered, null, 'unregistered when the trial ends');
  assert.equal(plugin.isOn(), false);

  (plugin as any).license = () => ({ id: 'L1', name: 'Acme', users: 3, devices: 6, tier: 'teams', issued: '' });
  (plugin as any).activation = () => ({ licenseId: 'L1', device: 'd', issuedAt: Date.now(), expiresAt: Date.now() + 1e9 });
  assert.equal(plugin.connect(), 'ok', 'a license works after the trial ends');
});
