// Loaded with `node --import`. Records each socket connect, UDP send and DNS
// lookup the process tries and rejects it, so a test can prove a run made none.
// The attempts go to a file because the process under test may swallow the
// thrown error. Each process that loads it also writes a `loaded` line, so an
// empty result cannot come from a process that ran without the guard.
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { appendFileSync } from 'node:fs';

const attemptsFile = process.env.SPARKFORENSICS_NETWORK_ATTEMPTS_FILE;
appendFileSync(attemptsFile, 'loaded\n');

function deny(call, target) {
  appendFileSync(attemptsFile, `${call} ${target}\n`);
  throw new Error(`network call blocked: ${call}`);
}

// Covers TCP, TLS, http(s) and fetch: each one ends in Socket.connect.
net.Socket.prototype.connect = function connect(...args) {
  deny('connect', JSON.stringify(args[0]));
};
dgram.Socket.prototype.send = function send(...args) {
  deny('send', JSON.stringify(args.slice(-2)));
};
dns.lookup = function lookup(hostname) {
  deny('lookup', hostname);
};
dns.promises.lookup = async function lookup(hostname) {
  deny('lookup', hostname);
};
