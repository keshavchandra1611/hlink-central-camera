import test from 'node:test';
import assert from 'node:assert';
import { hostsInSubnet } from '../src/main/discovery/subnet';
import { sweepPort } from '../src/main/discovery/sweep';
import { buildProbe } from '../src/main/discovery/onvif';
import { discoverCameras } from '../src/main/discovery/index';

test('hostsInSubnet for 192.168.1.10/255.255.255.0 returns 253 hosts without .0 .255 or self', () => {
  const hosts = hostsInSubnet('192.168.1.10', '255.255.255.0');
  assert.strictEqual(hosts.length, 253);
  assert.ok(!hosts.includes('192.168.1.0'));
  assert.ok(!hosts.includes('192.168.1.255'));
  assert.ok(!hosts.includes('192.168.1.10'));
  assert.ok(hosts.includes('192.168.1.1') && hosts.includes('192.168.1.254'));
});

test('hostsInSubnet covers a whole /22 (255.255.252.0), not just the first /24', () => {
  const hosts = hostsInSubnet('172.18.59.10', '255.255.252.0');
  assert.strictEqual(hosts.length, 1021); // 1022 usable minus self
  assert.ok(hosts.includes('172.18.56.1'));
  assert.ok(hosts.includes('172.18.59.228'));
  assert.ok(hosts.includes('172.18.59.254'));
  assert.ok(!hosts.includes('172.18.56.0'));
  assert.ok(!hosts.includes('172.18.59.255'));
});

test('hostsInSubnet caps a /16 at 1024 and keeps the window around own ip', () => {
  const hosts = hostsInSubnet('10.1.200.7', '255.255.0.0');
  assert.strictEqual(hosts.length, 1024);
  assert.ok(hosts.includes('10.1.200.8'));
  assert.ok(!hosts.includes('10.1.200.7'));
  assert.strictEqual(hostsInSubnet('10.1.200.7', '255.255.0.0', 10).length, 10);
});

test('hostsInSubnet returns [] for /31, /32 and bad input', () => {
  assert.deepStrictEqual(hostsInSubnet('10.0.0.1', '255.255.255.255'), []);
  assert.deepStrictEqual(hostsInSubnet('10.0.0.1', '255.255.255.254'), []);
  assert.deepStrictEqual(hostsInSubnet('nope', '255.255.255.0'), []);
});

test('sweepPort returns only hosts where connect resolves true (fake connect)', async () => {
  const open = new Set(['10.0.0.2', '10.0.0.5']);
  const hosts = ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.5'];
  const res = await sweepPort(hosts, 554, { connect: async (h) => open.has(h) });
  assert.deepStrictEqual(res.sort(), ['10.0.0.2', '10.0.0.5']);
});

test('sweepPort treats a throwing connect as closed', async () => {
  const res = await sweepPort(['a', 'b'], 554, { connect: async (h) => { if (h === 'a') throw new Error('x'); return true; } });
  assert.deepStrictEqual(res, ['b']);
});

test('sweepPort respects concurrency', async () => {
  let inFlight = 0;
  let max = 0;
  const hosts = Array.from({ length: 50 }, (_, i) => `h${i}`);
  await sweepPort(hosts, 554, {
    concurrency: 5,
    connect: async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return false;
    },
  });
  assert.ok(max <= 5, `max in flight ${max}`);
  assert.ok(max > 1);
});

test('buildProbe contains a Probe action and the given message id', () => {
  const xml = buildProbe('uuid:1234-abcd');
  assert.ok(xml.includes('http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe'));
  assert.ok(xml.includes('uuid:1234-abcd'));
});

const subs = () => [{ ip: '192.168.1.10', netmask: '255.255.255.0' }];

test('discoverCameras merges same ip from two sources into one entry with both sources', async () => {
  const { cameras, error } = await discoverCameras({
    localSubnets: subs,
    sweep: async () => ['192.168.1.50'],
    mdns: async () => [{ ip: '192.168.1.50', name: 'cam' }, { ip: '192.168.1.60', name: 'other' }],
    onvif: async () => [],
    hds: async () => [],
  });
  assert.strictEqual(error, undefined);
  const c = cameras.find((x) => x.ip === '192.168.1.50');
  assert.deepStrictEqual(c.sources.sort(), ['mdns', 'rtsp']);
  assert.strictEqual(c.name, 'cam');
  assert.strictEqual(cameras.length, 2);
});

test('discoverCameras survives a failing source', async () => {
  const { cameras } = await discoverCameras({
    localSubnets: subs,
    sweep: async () => { throw new Error('boom'); },
    mdns: async () => { throw new Error('boom'); },
    onvif: async () => [{ ip: '192.168.1.9', xaddrs: ['http://192.168.1.9/onvif/device_service'] }],
    hds: async () => [],
  });
  assert.deepStrictEqual(cameras.map((c) => [c.ip, c.sources]), [['192.168.1.9', ['onvif']]]);
});

test('discoverCameras returns error and empty list when no interfaces', async () => {
  const res = await discoverCameras({ localSubnets: () => [] });
  assert.deepStrictEqual(res.cameras, []);
  assert.ok(res.error && res.error.length > 0);
});

test('discoverCameras never throws even if localSubnets throws', async () => {
  const res = await discoverCameras({ localSubnets: () => { throw new Error('os fail'); } });
  assert.deepStrictEqual(res.cameras, []);
  assert.ok(res.error);
});

test('discoverCameras keeps the camera ID and MAC address that the hds source reports', async () => {
  const r = await discoverCameras({
    localSubnets: () => [{ ip: '10.0.0.2', netmask: '255.255.255.0' } as any],
    sweep: async () => ['10.0.0.9'],
    mdns: async () => [],
    onvif: async () => [],
    hds: async () => [{ ip: '10.0.0.9', name: 'IPCAM', uid: 'SSAU-480318-ADAFC', mac: 'FC:37:6D:1B:2D:8A' }],
  });
  assert.strictEqual(r.cameras.length, 1);
  assert.strictEqual(r.cameras[0].uid, 'SSAU-480318-ADAFC');
  assert.strictEqual(r.cameras[0].mac, 'FC:37:6D:1B:2D:8A');
  assert.deepStrictEqual(r.cameras[0].sources.sort(), ['hds', 'rtsp']);
});

import { checkCamera } from '../src/main/discovery/index';

test('checkCamera: a camera that answers at the typed address comes back with its ID', async () => {
  const asked: string[] = [];
  const cam = await checkCamera(' 10.0.0.9 ', {
    hds: async (ip) => { asked.push(ip); return [{ ip: '10.0.0.9', name: 'IPCAM', uid: 'SSAU-1', mac: 'FC:37' }, { ip: '10.0.0.77', uid: 'OTHER' }]; },
    port: async () => true,
  });
  assert.deepStrictEqual(asked, ['10.0.0.9']);
  assert.deepStrictEqual(cam, { ip: '10.0.0.9', sources: ['hds', 'rtsp'], name: 'IPCAM', uid: 'SSAU-1', mac: 'FC:37' });
});

test('checkCamera: a device with only the video port open is still found, without an ID', async () => {
  assert.deepStrictEqual(await checkCamera('10.0.0.9', { hds: async () => [], port: async () => true }), { ip: '10.0.0.9', sources: ['rtsp'] });
  assert.deepStrictEqual(await checkCamera('10.0.0.9', { hds: async () => { throw new Error('no socket'); }, port: async () => true }), { ip: '10.0.0.9', sources: ['rtsp'] });
});

test('checkCamera: nothing at the address, or not an address, is an error that says so', async () => {
  await assert.rejects(checkCamera('10.0.0.9', { hds: async () => [], port: async () => false }), /10\.0\.0\.9/);
  for (const bad of ['', 'camera', '10.0.0', '10.0.0.256', '10.0.0.9; rm', '010.0.0.9']) {
    await assert.rejects(checkCamera(bad, { hds: async () => { throw new Error('must not ask'); }, port: async () => true }), /IP address/, bad);
  }
});
