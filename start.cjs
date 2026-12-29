'use strict';
// The existing game creates one HTTP server at module load and does not export it.
// Capture only that synchronous construction. Restore Node's factory before serving requests.
const http = require('node:http');
const lake = require('./lake.cjs');
const factory = http.createServer;
let server;
try {
  http.createServer = function (...args) {
    server = factory.apply(this, args);
    return server;
  };
  require('./server.js');
} finally {
  http.createServer = factory;
}
function mount(event, handle) {
  const previous = server.listeners(event);
  if (previous.length !== 1) throw new Error('Unexpected legacy handler count: ' + event);
  server.off(event, previous[0]);
  server.on(event, function (req, ...rest) {
    if (req.url.startsWith('/lake/')) return handle(req, ...rest);
    return previous[0].call(this, req, ...rest);
  });
}
mount('request', lake.request);
mount('upgrade', lake.upgrade);
