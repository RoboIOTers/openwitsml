#!/usr/bin/env node
// WITS0 rig simulator: sends one record 1 per second with plausible drilling values, the way a rig
// system or mud-logging unit does. Use it to try a WITS0 feed without a rig.
//
//   node tools/wits-sim.mjs                       TCP server on :7400 (the feed connects to it: tcp-client)
//   node tools/wits-sim.mjs --connect host:port   TCP client (the feed listens: tcp-server)
//   node tools/wits-sim.mjs --udp host:port       UDP datagrams (the feed listens: udp)
//   options: --port 7400  --interval 1000  --count N (stop after N records)  --start-depth 1250
//            --status (print one `@status {json}` line a second, for a program that shows the feed)
import { createSocket } from 'node:dgram';
import { connect, createServer } from 'node:net';
import { parseArgs } from 'node:util';

const { values: o } = parseArgs({
  options: {
    port: { type: 'string', default: '7400' },
    connect: { type: 'string' },
    udp: { type: 'string' },
    interval: { type: 'string', default: '1000' },
    count: { type: 'string' },
    'start-depth': { type: 'string', default: '1250' },
    status: { type: 'boolean', default: false },
  },
});

let depth = Number(o['start-depth']);
let n = 0;
let receivers = 0;
if (o.status) setInterval(() => console.log(`@status ${JSON.stringify({ records: n, depth: Math.round(depth * 100) / 100, receivers })}`), 1000).unref();
const max = o.count ? Number(o.count) : Infinity;

function record() {
  const t = n++;
  const rop = 18 + 6 * Math.sin(t / 30);
  depth += rop / 3600;
  const v = (x, d = 2) => x.toFixed(d);
  const now = new Date();
  const p = (x) => String(x).padStart(2, '0');
  const lines = [
    ['0101', 'Noor-01'],
    ['0105', `${p(now.getUTCFullYear() % 100)}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`],
    ['0106', `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`],
    ['0107', '1'],
    ['0108', v(depth - 0.3)],
    ['0110', v(depth)],
    ['0112', v(12 + 10 * Math.sin(t / 50))],
    ['0113', v(rop)],
    ['0114', v(820 + 15 * Math.sin(t / 7))],
    ['0116', v(80 + 5 * Math.cos(t / 11))],
    ['0118', v(12.5 + Math.sin(t / 5), 3)],
    ['0120', v(120 + 4 * Math.sin(t / 9), 1)],
    ['0121', v(17850 + 120 * Math.sin(t / 13), 0)],
    ['0123', v(95 + Math.sin(t / 17), 1)],
    ['0130', v(2650 + 20 * Math.sin(t / 19), 0)],
    ['0131', t % 60 === 59 ? '-999.25' : v(1.21 + 0.005 * Math.sin(t / 23), 3)],
    ['0140', v(0.8 + 0.4 * Math.abs(Math.sin(t / 29)), 2)],
  ];
  return `&&\r\n${lines.map(([c, x]) => `${c}${x}`).join('\r\n')}\r\n!!\r\n`;
}

function every(send, done) {
  const timer = setInterval(() => {
    if (n >= max) {
      clearInterval(timer);
      done?.();
      return;
    }
    send(record());
  }, Number(o.interval));
}

if (o.udp) {
  const [host, port] = o.udp.split(':');
  const sock = createSocket('udp4');
  console.log(`sending WITS0 record 1 over UDP to ${host}:${port}`);
  every((txt) => sock.send(Buffer.from(txt, 'latin1'), Number(port), host), () => sock.close());
} else if (o.connect) {
  const [host, port] = o.connect.split(':');
  const s = connect(Number(port), host, () => {
    receivers = 1;
    console.log(`connected to ${o.connect}, sending WITS0 record 1`);
  });
  s.on('error', (e) => (console.error(e.message), process.exit(1)));
  every((txt) => s.write(txt, 'latin1'), () => s.end());
} else {
  const clients = new Set();
  createServer((s) => {
    clients.add(s);
    receivers = clients.size;
    console.log(`receiver connected: ${s.remoteAddress}:${s.remotePort}`);
    s.on('close', () => {
      clients.delete(s);
      receivers = clients.size;
    });
    s.on('error', () => undefined);
  }).listen(Number(o.port), () => console.log(`WITS0 simulator listening on :${o.port}`));
  every((txt) => clients.forEach((s) => s.write(txt, 'latin1')), () => process.exit(0));
}

// Started by a program that holds our stdin (the Rig Simulator window): leave when it lets go.
if (process.env.OPENWITSML_EXIT_WITH_STDIN === '1') {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
