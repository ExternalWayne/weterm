import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pathBaseName, localParentPath, joinLocalPath, isLocalRoot, hasParentRow,
  splitLocalPath, fileUriToPath, isWindowsPath,
} from '../src/platform.ts';
import { topLevelSelection, validateLocalFileName, hasParentRow as logicHasParentRow } from '../src/logic.ts';

test('base names resolve for POSIX, tilde and Windows paths', () => {
  assert.equal(pathBaseName('/Users/w/report.txt'), 'report.txt');
  assert.equal(pathBaseName('~/notes/todo.md'), 'todo.md');
  assert.equal(pathBaseName('/'), '/');
  assert.equal(pathBaseName('C:\\Users\\w\\report.txt'), 'report.txt');
  assert.equal(pathBaseName('C:\\report.txt'), 'report.txt');
  assert.equal(pathBaseName('C:/'), 'C:/');
  assert.equal(pathBaseName('C:\\'), 'C:\\');
  assert.equal(pathBaseName('C:'), 'C:');
});

test('local parent paths walk drive roots correctly', () => {
  assert.equal(localParentPath('/a/b/c'), '/a/b');
  assert.equal(localParentPath('/a'), '/');
  assert.equal(localParentPath('~/foo'), '~');
  assert.equal(localParentPath('~/foo/bar'), '~/foo');
  assert.equal(localParentPath('C:\\a\\b'), 'C:\\a');
  assert.equal(localParentPath('C:\\a'), 'C:\\');
  assert.equal(localParentPath('C:\\'), 'C:\\');
  assert.equal(localParentPath('C:'), 'C:');
});

test('join uses the base path separator style', () => {
  assert.equal(joinLocalPath('/a/b', 'c'), '/a/b/c');
  assert.equal(joinLocalPath('~/Desktop', 'note.txt'), '~/Desktop/note.txt');
  assert.equal(joinLocalPath('C:\\Users', 'w'), 'C:\\Users\\w');
  assert.equal(joinLocalPath('C:', 'a.txt'), 'C:\\a.txt');
  assert.equal(joinLocalPath('/', 'root.txt'), '/root.txt');
  assert.equal(joinLocalPath('C:\\dir\\', 'a', 'b'), 'C:\\dir\\a\\b');
});

test('root detection covers POSIX, home and drive roots', () => {
  assert.ok(isLocalRoot('/'));
  assert.ok(isLocalRoot('~'));
  assert.ok(isLocalRoot('C:\\'));
  assert.ok(isLocalRoot('C:'));
  assert.ok(!isLocalRoot('/a'));
  assert.ok(!isLocalRoot('C:\\a'));
});

test('parent row visibility matches local root rules', () => {
  assert.ok(hasParentRow('/a', false));
  assert.ok(!hasParentRow('/', false));
  assert.ok(hasParentRow('/a', true));
  assert.ok(hasParentRow('~/a', true));
  assert.ok(hasParentRow('C:\\a', true));
  assert.ok(!hasParentRow('/', true));
  assert.ok(!hasParentRow('~', true));
  assert.ok(!hasParentRow('C:\\', true));
  // Remote Windows-style drive roots hide the parent row too
  assert.ok(!hasParentRow('C:\\', false));
  assert.ok(!hasParentRow('C:/', false));
  assert.ok(!hasParentRow('C:', false));
  assert.ok(hasParentRow('C:\\Users', false));
  assert.ok(hasParentRow('/home', false));
  // logic.ts helper agrees with platform.ts
  assert.equal(logicHasParentRow('C:\\a', true), true);
  assert.equal(logicHasParentRow('C:\\', true), false);
  assert.equal(logicHasParentRow('C:\\', false), false);
  assert.equal(logicHasParentRow('C:\\Users', false), true);
});

test('split local path yields parent and name, rejecting roots', () => {
  assert.deepEqual(splitLocalPath('/Users/w/a.txt'), { parent: '/Users/w', name: 'a.txt' });
  assert.deepEqual(splitLocalPath('C:\\Users\\w\\a.txt'), { parent: 'C:\\Users\\w', name: 'a.txt' });
  assert.deepEqual(splitLocalPath('C:\\a.txt'), { parent: 'C:\\', name: 'a.txt' });
  assert.equal(splitLocalPath('/'), null);
  assert.equal(splitLocalPath('C:\\'), null);
  assert.equal(splitLocalPath('a.txt'), null);
});

test('file URIs decode to native local paths', () => {
  assert.equal(fileUriToPath('file:///Users/w/a%20b.txt'), '/Users/w/a b.txt');
  assert.equal(fileUriToPath('file://localhost/Users/w/a.txt'), '/Users/w/a.txt');
  assert.equal(fileUriToPath('file:///C:/Users/w/a.txt'), 'C:/Users/w/a.txt');
  assert.equal(fileUriToPath('file:///C:/Users/w/a%20b.txt'), 'C:/Users/w/a b.txt');
  // iOS document picker returns percent-encoded file URLs for picked files.
  assert.equal(
    fileUriToPath('file:///private/var/mobile/Containers/Data/Application/ABC/tmp/My%20Key.pem'),
    '/private/var/mobile/Containers/Data/Application/ABC/tmp/My Key.pem',
  );
});

test('windows path detection accepts drives and backslashes', () => {
  assert.ok(isWindowsPath('C:\\Users'));
  assert.ok(isWindowsPath('C:/Users'));
  assert.ok(!isWindowsPath('/Users/w'));
  assert.ok(!isWindowsPath('~/Desktop'));
});

test('raw picker paths preserve percent signs, whitespace and POSIX backslashes', () => {
  const path = '/Users/w/a%2Fb%20c \\name ';
  assert.equal(fileUriToPath(path), path);
  assert.equal(fileUriToPath('file:///Users/w/a%2520b'), '/Users/w/a%20b');
  assert.equal(pathBaseName(path), 'a%2Fb%20c \\name ');
  assert.equal(localParentPath(path), '/Users/w');
  assert.equal(joinLocalPath('/Users/w', '\\name\\'), '/Users/w/\\name\\');
  assert.deepEqual(splitLocalPath(path), { parent: '/Users/w', name: 'a%2Fb%20c \\name ' });
});

test('top level selection also nests windows child paths', () => {
  const files = [
    { path: 'C:\\a', is_dir: true },
    { path: 'C:\\a\\b.txt', is_dir: false },
    { path: 'C:\\ab.txt', is_dir: false },
  ];
  assert.deepEqual(topLevelSelection(files), [files[0], files[2]]);
});

test('local file names reject windows-only illegal characters', () => {
  for (const name of ['a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a ', 'a.']) {
    assert.ok(validateLocalFileName(name), name);
  }
  assert.equal(validateLocalFileName('report 2026.txt'), null);
  assert.equal(validateLocalFileName('中文.txt'), null);
  assert.ok(validateLocalFileName('CON')); // reserved names stay rejected
  assert.ok(validateLocalFileName('')); // empty stays rejected
});
