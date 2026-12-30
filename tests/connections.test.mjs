import test from 'node:test';
import assert from 'node:assert/strict';
import { canReuseSecret, checkConnectionEdit, createConnectionStore } from '../src/savedConnections.ts';
import { applyLinkClose, formatAddress, linkDisplay, nextRefreshMs, pairingInput, targetStatus } from '../src/mobile/desktopLink.ts';
import { expectTerminalClose, isTerminalClosing } from '../src/terminalClose.ts';

test('a confirmed disconnect silences only those terminals, not later logins or rejected changes', () => {
  const ssh = { id: 'active', host: '10.1.0.1' };
  const other = { ...ssh, id: 'other' };
  assert.equal(isTerminalClosing(ssh), false);
  expectTerminalClose([ssh]);
  assert.equal(isTerminalClosing(ssh), true);
  assert.equal(isTerminalClosing(other), false);
  const undo = expectTerminalClose([ssh, other]);
  assert.equal(isTerminalClosing(other), true);
  undo();
  assert.equal(isTerminalClosing(other), false);
  assert.equal(isTerminalClosing(ssh), true);
  assert.equal(isTerminalClosing({ ...ssh, id: 'reconnected' }), false);
});

test('iOS input tolerates IME spacing and line breaks without changing token characters', () => {
  assert.equal(pairingInput('  WT1. q-0V_\r\nF1\u00a0'), 'WT1.q-0V_F1');
  assert.equal(pairingInput('WT1.abc!'), 'WT1.abc!');
});

const saved = { host: '10.0.0.1', port: 22, username: 'demo', authType: 'password', name: 'old', hasKeychainSecret: true };

function fixture(initial = [saved]) {
  const calls = [];
  const warnings = [];
  let list = initial;
  let fail;
  const store = createConnectionStore(async (name, args) => {
    calls.push([name, args]);
    if (name === fail) throw new Error('simulated failure');
    if (name === 'load_connections') return list;
    if (name === 'save_connections') {
      assert.ok(!args.list.some(item => Object.hasOwn(item, 'password')));
    }
  }, entries => { list = entries; }, error => warnings.push(error));
  return { store, calls, warnings, entries: () => list, fail: name => { fail = name; } };
}

test('saved secrets are bound to user, endpoint, authentication type and private key', () => {
  assert.ok(canReuseSecret(saved, { ...saved, name: 'renamed' }));
  for (const patch of [{ host: '10.0.0.2' }, { port: 2222 }, { username: 'other' }, { authType: 'key' }, { authType: 'agent' }]) {
    assert.ok(!canReuseSecret(saved, { ...saved, ...patch }));
  }
  const key = { ...saved, authType: 'key', keyPath: '/key.pem' };
  assert.ok(canReuseSecret(key, key));
  assert.ok(!canReuseSecret(key, { ...key, keyPath: '/other.pem' }));
  assert.ok(!canReuseSecret({ ...key, hasKeychainSecret: false }, key));
});

test('a failed edit preserves the old history entry and old Keychain secret, and the queue recovers', async () => {
  const f = fixture();
  const next = { ...saved, port: 2022 };
  await assert.rejects(f.store.edit(saved, next), /Enter the password/);
  for (const failure of ['keychain_save', 'save_connections']) {
    f.fail(failure);
    await assert.rejects(f.store.edit(saved, next, 'submitted'), /simulated failure/);
    assert.deepEqual(f.entries(), [saved]);
    assert.ok(!f.calls.some(([command, args]) => command === 'keychain_delete' && args.port === 22));
  }
  f.fail(undefined);
  await f.store.edit(saved, next, 'submitted');
  assert.deepEqual(JSON.parse(JSON.stringify(f.entries())), [next]);
  assert.deepEqual(f.calls.slice(-3).map(([name]) => name), ['save_connections', 'keychain_save', 'keychain_delete']);
  assert.equal(f.calls.at(-1)[1].port, 22);
});

test('metadata errors cannot replace an existing password, and denied Keychain access leaves a usable new entry', async () => {
  const f = fixture();
  f.fail('save_connections');
  await assert.rejects(f.store.edit(saved, { ...saved, name: 'renamed' }, 'changed'), /simulated failure/);
  assert.ok(!f.calls.some(([name]) => name === 'keychain_save'));
  f.fail('keychain_save');
  await f.store.remember({ ...saved, host: '10.0.0.2', password: 'not saved' });
  assert.equal(f.entries()[0].hasKeychainSecret, false);
  assert.equal(f.entries()[1].hasKeychainSecret, true);
  assert.equal(f.warnings.length, 1);
});

test('editing a mobile connection moves metadata without exposing the secret or creating duplicates', async () => {
  const f = fixture([{ ...saved, order: 2, favorite: true, group: 'servers' }]);
  const config = { ...saved, id: 'live', host: '10.0.0.2', password: 'typed' };
  await f.store.remember(config, saved);
  const [entry] = f.entries();
  assert.equal(f.entries().length, 1);
  assert.equal(entry.host, config.host);
  assert.equal(entry.order, 2);
  assert.equal(entry.group, 'servers');
  assert.equal(entry.favorite, true);
  assert.equal(entry.hasKeychainSecret, true);
  assert.ok(!('password' in entry || 'id' in entry));
  assert.equal(f.calls.at(-1)[1].host, saved.host);
});

test('reordering and concurrent saves retain both entries and never send stale metadata to the Keychain', async () => {
  const f = fixture();
  await Promise.all([
    f.store.remember({ ...saved, name: 'updated', password: 'from Keychain' }, saved, true),
    f.store.remember({ ...saved, host: 'new.example', password: 'typed' }),
    f.store.reorder([{ ...saved, order: 1 }]),
  ]);
  await f.store.flush();
  assert.equal(f.entries().length, 2);
  assert.equal(f.entries()[1].name, 'updated');
  assert.equal(f.entries()[1].order, 1);
  assert.deepEqual(f.calls.filter(([command]) => command === 'keychain_save').map(([, args]) => args.host), ['new.example']);
  assert.equal(f.calls.filter(([command]) => command === 'load_connections').length, 1);
});

test('duplicate edits, stale edits and failed removals cannot discard other credentials', async () => {
  const other = { ...saved, port: 2222 };
  assert.throws(() => checkConnectionEdit([other], saved, saved), /removed/);
  const f = fixture([saved, other]);
  await assert.rejects(f.store.edit(saved, other, 'test'), /already exists/);
  f.fail('save_connections');
  await assert.rejects(f.store.remove(saved), /simulated failure/);
  assert.deepEqual(f.entries(), [saved, other]);
  assert.ok(!f.calls.some(([command]) => command.startsWith('keychain')));
  f.fail('keychain_delete');
  await f.store.remove(saved);
  assert.deepEqual(f.entries(), [other]);
  assert.equal(f.warnings.length, 1);
});

test('an offline Mac always overrides cached reachability including IPv6 and non-default ports', () => {
  const v6 = { host: '2001:db8::10', port: 2022, available: true };
  const link = { desktopId: 'mac', connected: true, targets: [v6] };
  assert.equal(formatAddress(v6), '[2001:db8::10]:2022');
  assert.equal(formatAddress(saved), '10.0.0.1:22');
  assert.equal(targetStatus(link, v6), '可连接');
  assert.equal(targetStatus(link, { ...v6, available: false }), '断开');
  assert.equal(targetStatus(link, { ...v6, available: null }), '检查中');
  assert.equal(targetStatus({ ...link, connected: false }, v6), '断开');
  assert.equal(targetStatus({ ...link, desktopId: null }, v6), '断开');
  assert.ok(nextRefreshMs({ ...link, targets: [{ ...v6, available: null }] }) < nextRefreshMs(link));
});

test('a native disconnect disables cached IPs at once, but a delayed event cannot disconnect a replacement link', () => {
  const target = { host: '10.0.0.8', port: 2222, available: true };
  const live = { desktopId: 'mac', connected: true, connectionId: 0, targets: [target] };
  const offline = applyLinkClose(live, 0);
  assert.equal(targetStatus(offline, target), '断开');
  assert.equal(offline.connectionId, null);
  assert.equal(offline.targets, live.targets);
  assert.equal(applyLinkClose(null, 0), null);
  assert.equal(applyLinkClose(live, null), live);
  const resumed = { ...live, connectionId: 1 };
  assert.equal(applyLinkClose(resumed, 0), resumed);
  assert.equal(targetStatus(resumed, target), '可连接');
});

test('mobile shows the actual QUIC path and RTT without inventing unavailable measurements', async () => {
  const { pathLabel, linkModes, modeNames } = await import('../src/linkMode.ts');
  assert.deepEqual(linkModes.map(mode => modeNames[mode]), ['智能连接', '仅直连', '自定义中继']);
  assert.equal(pathLabel({ transport: 'direct', rttMs: 0 }, true), 'P2P 直连 · <1 ms');
  assert.equal(pathLabel({ transport: 'relay', rttMs: 76 }, true), '中继连接 · 76 ms');
  assert.equal(pathLabel({ transport: 'relay', rttMs: null }, true), '中继连接 · 测量中');
  assert.equal(pathLabel(null, true), '正在检测路径…');
  assert.equal(pathLabel({ transport: 'direct', rttMs: 25 }, false), '断开');
  const online = { connected: true, connectionId: 9, path: { transport: 'relay', rttMs: 42 }, targets: [] };
  assert.equal(applyLinkClose(online, 9).path, null);
  assert.equal(applyLinkClose(online, 8).path.rttMs, 42);
  assert.ok(nextRefreshMs(online) < nextRefreshMs({ ...online, path: { transport: 'direct', rttMs: 13 } }));
  assert.equal(pairingInput('WT2. abc\nxyz'), 'WT2.abcxyz');
});

test('a planned mode change hides the previous path and expected close, then shows the actual result', () => {
  const old = { mode: 'custom', connected: true, directOnly: false, connectionId: 8, path: { transport: 'relay', rttMs: 88 }, error: null };
  const closed = applyLinkClose(old, 8);
  for (const link of [old, closed]) {
    assert.deepEqual(linkDisplay(link, 'direct'), { mode: 'direct', detail: '正在切换到仅直连…', error: null });
    assert.deepEqual(linkDisplay(link, 'forget'), { mode: 'custom', detail: '正在解除配对…', error: null });
  }
  assert.equal(linkDisplay({ ...closed, directOnly: true }, 'forget').mode, 'direct');
  const failed = { ...closed, directOnly: true, error: '无法直连' };
  assert.deepEqual(linkDisplay(failed, null), { mode: 'direct', detail: '断开', error: '无法直连' });
  assert.equal(linkDisplay(failed, 'custom').detail, '正在切换到自定义中继…');
  assert.equal(linkDisplay(failed, 'smart').detail, '正在切换到智能连接…');
  const resumed = { ...old, connectionId: 9, path: { transport: 'direct', rttMs: 4 } };
  assert.deepEqual(linkDisplay(resumed, null), { mode: 'custom', detail: 'P2P 直连 · 4 ms', error: null });
});

test('pairing QR keeps whole modules legible at 1x through the largest WT2 code', async () => {
  const { qrDisplaySize } = await import('../src/linkMode.ts');
  for (const modules of [57, 61, 77, 81, 89, 117, 121]) {
    const size = qrDisplaySize(modules);
    assert.ok(size <= 374);
    assert.equal(size % modules, 0);
    assert.ok(size / modules >= 3);
  }
});
