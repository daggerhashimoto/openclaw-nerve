'use strict';

function serverOrigin(value) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  if (url.protocol === 'https:') return url.origin;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return local && url.protocol === 'http:' ? url.origin : null;
}

function belongsToServer(value, server) {
  const url = URL.parse(value);
  return Boolean(server && url && !url.username && !url.password &&
    (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === server);
}

module.exports = { serverOrigin, belongsToServer };
