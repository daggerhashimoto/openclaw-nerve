const { test } = require('node:test');
const assert = require('node:assert/strict');
const { serverOrigin, belongsToServer } = require('./origin.cjs');

test('accepts HTTPS servers and loopback development servers', () => {
  assert.equal(serverOrigin('https://NERVE.example:443/'), 'https://nerve.example');
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const local = `http://${host}:3080`;
    assert.equal(serverOrigin(local), local);
  }
});

test('rejects cleartext remote servers, credentials and non-origin input', () => {
  for (const value of ['not a URL', 'http://localhost.example', 'http://127.0.0.1@example.org',
    'https://user:pass@example.org', 'https://example.org/path', 'https://example.org/?token=secret',
    'https://example.org/#token', 'file:///tmp', 'javascript:alert(1)']) {
    assert.equal(serverOrigin(value), null, value);
  }
});

test('allows routes but not other authorities or embedded origins', () => {
  const origin = 'https://nerve.example';
  assert.equal(belongsToServer(`${origin}/chat?room=1`, origin), true);
  for (const url of [`${origin}.other.org`, `${origin}:8443`, 'http://nerve.example',
    `blob:${origin}/id`, 'https://user@nerve.example', 'file:///tmp/setup.html']) {
    assert.equal(belongsToServer(url, origin), false, url);
  }
});
