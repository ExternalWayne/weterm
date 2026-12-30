import test from 'node:test';
import assert from 'node:assert/strict';
import { createId, parseQuickConnection, validateConnection, connectionKey, uniqueFileName, shellQuote, topLevelSelection, parseTheme, validateFileName, normalizeHost, sortFileEntries } from '../src/logic.ts';

test('quick connect parses host, port and bracketed IPv6', () => {
  assert.deepEqual(parseQuickConnection(' ssh://alice@example.com:2222 '), { user: 'alice', host: 'example.com', port: 2222 });
  assert.deepEqual(parseQuickConnection('alice@[::1]:2222'), { user: 'alice', host: '::1', port: 2222 });
  assert.equal(parseQuickConnection('alice@2001:db8::1').host, '2001:db8::1');
});
test('quick connect rejects malformed ports and IPv6', () => {
  for (const text of ['alice@host:0','alice@host:65536','alice@abc:bad','alice@:::','alice@host:','@host','a b@host','alice@a/b']) assert.throws(() => parseQuickConnection(text), undefined, text);
});
test('connection validation covers port, missing keys, IPv6 and invalid hosts', () => {
  assert.ok(validateConnection('host', 'user', 1.5, 'password', ''));
  assert.ok(validateConnection('host', 'user', 22, 'key', ''));
  assert.equal(validateConnection('host', 'user', 22, 'key', '~/.ssh/id_ed25519'), null);
  assert.equal(validateConnection('::1', 'user', 22, 'password', ''), null);
  assert.equal(validateConnection('2001:db8::1', 'user', 22, 'password', ''), null);
  assert.equal(validateConnection('[::1]', 'user', 22, 'password', ''), null);
  assert.equal(normalizeHost('[::1]'), '::1');
  for (const host of ['bad host', 'http://host', 'user@host', '-bad.com', 'bad-.com', 'a..b', '.a', 'a.', '256.1.1.1', '1.2.3', 'a_b', ':::', '2001:db8::zz']) {
    assert.ok(validateConnection(host, 'user', 22, 'password', ''), host);
  }
  assert.notEqual(connectionKey({username:'user',host:'host',port:22}), connectionKey({username:'user',host:'host',port:2222}));
});
test('copy names preserve dotfiles, extensions, directory names and reservations', () => {
  const names = new Set(['.env','a.txt','a (1).txt','project.v2']);
  assert.equal(uniqueFileName('.env', names), '.env (1)');
  assert.equal(uniqueFileName('a.txt', names), 'a (2).txt');
  assert.equal(uniqueFileName('a.txt', names), 'a (3).txt');
  assert.equal(uniqueFileName('project.v2', names, true), 'project.v2 (1)');
});
test('parent selection prevents duplicate destructive child operations', () => {
  const files = [{path:'/a',is_dir:true},{path:'/a/b',is_dir:false},{path:'/ab',is_dir:false}];
  assert.deepEqual(topLevelSelection(files), [files[0],files[2]]);
});
test('shell quoting treats command substitutions as literal paths', () => {
  assert.equal(shellQuote("a'b $(whoami)"), "'a'\\''b $(whoami)'");
});
test('file names reject path traversal, controls, reserved names while allowing Unicode', () => {
  for (const name of ['', '..', '.', 'a/b', 'a\nb', '\x00', 'CON', 'nul.txt', 'COM1', 'LPT9.log']) assert.ok(validateFileName(name), name);
  assert.equal(validateFileName('中文 report.txt'), null);
  assert.equal(validateFileName('console.txt'), null);
});
test('file list sorting keeps folders first and sorts selected column descending', () => {
  const entry = (name, is_dir, size, modified, permissions = '-rw-r--r--', owner = '1000') =>
    ({ name, is_dir, size, modified, permissions, owner });
  const files = [
    entry('small.txt', false, 10, '2026-08-10 10:00 UTC'),
    entry('big.txt', false, 500, '2026-08-12 10:00 UTC'),
    entry('mid.txt', false, 100, '2026-08-11 10:00 UTC'),
    entry('folder', true, 0, '2026-08-13 10:00 UTC', 'drwxr-xr-x'),
    entry('.hidden', false, 9999, '2026-08-14 10:00 UTC'),
  ];
  assert.deepEqual(sortFileEntries(files, { key: 'size', direction: 'desc' }).map(f => f.name),
    ['folder', 'big.txt', 'mid.txt', 'small.txt', '.hidden']);
  assert.deepEqual(sortFileEntries(files, { key: 'modified', direction: 'desc' }).map(f => f.name),
    ['folder', 'big.txt', 'mid.txt', 'small.txt', '.hidden']);
  assert.deepEqual(sortFileEntries(files, { key: 'size', direction: 'asc' }).map(f => f.name),
    ['folder', 'small.txt', 'mid.txt', 'big.txt', '.hidden']);
  const visible = files.filter(f => !f.name.startsWith('.'));
  const withMissing = [...visible, entry('unknown.txt', false, 1, '--')];
  assert.equal(sortFileEntries(withMissing, { key: 'modified', direction: 'desc' }).at(-1).name, 'unknown.txt');
  assert.equal(sortFileEntries(withMissing, { key: 'modified', direction: 'asc' }).at(-1).name, 'unknown.txt');
});
test('theme import only accepts supported color variables', () => {
  assert.deepEqual(parseTheme('{"--bg":"#123ABC","--unknown":"red","--fg":"url(x)"}'), {'--bg':'#123ABC'});
  for (const raw of ['null', '[]', '{}', '{"--bg":"url(x)"}']) assert.throws(() => parseTheme(raw));
});

test('older mobile WebViews can create unique transfer and session identifiers', () => {
  const cryptoWithoutUUID = { getRandomValues: array => crypto.getRandomValues(array) };
  const first = createId(cryptoWithoutUUID);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, createId(cryptoWithoutUUID));
});
