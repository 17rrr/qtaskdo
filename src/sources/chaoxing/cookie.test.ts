import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieJar } from './cookie.ts';

test('解析初始 Cookie 头', () => {
  const jar = createCookieJar('UID=1; _uid=2; fid=503');
  assert.equal(jar.header(), 'UID=1; _uid=2; fid=503');
  assert.equal(jar.size(), 3);
});

test('吸收多个 Set-Cookie，并忽略属性', () => {
  const jar = createCookieJar();
  const headers = new Headers();
  headers.append('set-cookie', 'JSESSIONID=abc; Path=/; HttpOnly');
  headers.append('set-cookie', 'route=node1; Path=/; Secure');

  jar.update(headers);
  assert.equal(jar.header(), 'JSESSIONID=abc; route=node1');
});

test('Max-Age<=0 的 Set-Cookie 删除已有值', () => {
  const jar = createCookieJar('UID=1; _uid=2');
  const headers = new Headers();
  headers.append('set-cookie', 'UID=; Max-Age=0; Path=/');

  jar.update(headers);
  assert.equal(jar.header(), '_uid=2');
  assert.equal(jar.size(), 1);
});

test('clear 清空会话', () => {
  const jar = createCookieJar('UID=1');
  jar.clear();
  assert.equal(jar.header(), '');
  assert.equal(jar.size(), 0);
});

test('Max-Age 优先于过期的 Expires（RFC 6265）', () => {
  const jar = createCookieJar();
  const headers = new Headers();
  headers.append(
    'set-cookie',
    '_uid=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=86400',
  );
  jar.update(headers);
  assert.equal(jar.header(), '_uid=1');
});

test('过期 Cookie 不再发送', () => {
  let nowMs = 0;
  const jar = createCookieJar('', () => nowMs);
  const headers = new Headers();
  headers.append('set-cookie', 'SESSION=abc; Max-Age=60');
  jar.update(headers);

  assert.equal(jar.header(), 'SESSION=abc');
  nowMs = 60_001;
  assert.equal(jar.header(), '');
  assert.equal(jar.size(), 0);
});
