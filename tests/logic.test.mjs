import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuickConnection, validateConnection, connectionKey, uniqueFileName, shellQuote, topLevelSelection, parseTheme, validateFileName } from '../src/logic.ts';

test('quick connect parses host, port and bracketed IPv6', () => {
  assert.deepEqual(parseQuickConnection(' ssh://alice@example.com:2222 '), { user: 'alice', host: 'example.com', port: 2222 });
  assert.deepEqual(parseQuickConnection('alice@[::1]:2222'), { user: 'alice', host: '::1', port: 2222 });
  assert.equal(parseQuickConnection('alice@2001:db8::1').host, '2001:db8::1');
});
test('quick connect rejects malformed ports and IPv6', () => {
  for (const text of ['alice@host:0','alice@host:65536','alice@abc:bad','alice@:::','alice@host:','@host','a b@host','alice@a/b']) assert.throws(() => parseQuickConnection(text), undefined, text);
});
test('connection validation covers port and missing keys', () => {
  assert.ok(validateConnection('host', 'user', 1.5, 'password', ''));
  assert.ok(validateConnection('host', 'user', 22, 'key', ''));
  assert.equal(validateConnection('host', 'user', 22, 'key', '~/.ssh/id_ed25519'), null);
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
test('file names reject path traversal and controls while allowing Unicode', () => {
  for (const name of ['', '..', '.', 'a/b', 'a\nb', '\x00']) assert.ok(validateFileName(name));
  assert.equal(validateFileName('中文 report.txt'), null);
});
test('theme import only accepts supported color variables', () => {
  assert.deepEqual(parseTheme('{"--bg":"#123ABC","--unknown":"red","--fg":"url(x)"}'), {'--bg':'#123ABC'});
  for (const raw of ['null', '[]', '{}', '{"--bg":"url(x)"}']) assert.throws(() => parseTheme(raw));
});
