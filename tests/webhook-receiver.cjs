// Test server preload only. Redirect reserved test hostnames into the local test process.
/* eslint-disable @typescript-eslint/no-require-imports */
const dns = require('node:dns/promises')
const http = require('node:http')
const https = require('node:https')
if (!process.env.WEBHOOK_TEST_PORT || !['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)
  || process.env.SMTP_HOST !== '127.0.0.1') throw Error('Use an isolated local test environment')

const lookup = dns.lookup
dns.lookup = async (name, ...args) => name === 'receiver.invalid'
  ? { address: '192.1.1.1', family: 4 } : lookup(name, ...args)
const request = https.request
https.request = (url, options, callback) => {
  if (url?.hostname !== 'receiver.invalid') return request(url, options, callback)
  return http.request({
    hostname: '127.0.0.1', port: process.env.WEBHOOK_TEST_PORT, path: url.pathname,
    method: options.method, headers: options.headers, signal: options.signal,
  }, callback)
}
