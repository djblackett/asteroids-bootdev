/**
 * Phase 0: does a real Chromium (the Linux one Playwright installs in WSL) reach the probe server over the impaired links by
 * WebSocket, WebTransport and WebRTC, with no relay in the path? Feasibility only. Uses the `server` half of impairment-probe.mjs.
 *
 *   browser-check.mjs <cert.pem> <seconds> <bytes>     (run by impairment-probe.sh)
 */
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';

const [, , certPath, secondsText, bytesText] = process.argv;
const seconds = Number(secondsText);
const hash = [...createHash('sha256').update(new X509Certificate(readFileSync(certPath)).raw).digest()];
// WebTransport exists only in a secure context; a page from localhost counts as one, a plain http page from an address does not.
const http = createServer((_, res) => res.setHeader('content-type', 'text/html').end('<!doctype html><title>probe</title>')).listen(0, '127.0.0.1');
await new Promise((r) => http.once('listening', r));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`http://localhost:${http.address().port}/`);
const result = await page.evaluate(
  async ({ hash, seconds, count, bytes }) => {
    const ask = JSON.stringify({ count, bytes });
    const rows = {};
    const notes = { userAgent: navigator.userAgent, secureContext: isSecureContext };
    const receiver = (name) => {
      const got = (rows[name] = { seen: new Set(), last: null, newest: -1, gaps: [] });
      return (data) => {
        const view = data instanceof ArrayBuffer ? new DataView(data) : new DataView(data.buffer, data.byteOffset, data.byteLength);
        const seq = view.getFloat64(0, true);
        const at = performance.now();
        got.seen.add(seq);
        if (seq <= got.newest) return;
        if (got.last !== null) got.gaps.push(at - got.last);
        got.last = at;
        got.newest = seq;
      };
    };
    const starts = [];
    const attempt = async (name, make) => {
      const began = performance.now();
      try {
        starts.push(await Promise.race([make(receiver(name)), new Promise((_, j) => setTimeout(() => j(new Error('timed out')), 10000))]));
        notes[`${name} connect ms`] = Math.round(performance.now() - began);
      } catch (e) {
        notes[`${name} failed`] = String(e);
      }
    };
    await attempt('WebSocket', async (on) => {
      const ws = new WebSocket('ws://10.231.1.2:5001');
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (e) => on(e.data);
      await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = () => j(new Error('refused')))));
      return () => ws.send(ask);
    });
    await attempt('WebTransport datagrams', async (on) => {
      const wt = new WebTransport('https://10.231.2.2:5002/datagram', { serverCertificateHashes: [{ algorithm: 'sha-256', value: new Uint8Array(hash) }] });
      await wt.ready;
      notes.maxDatagramSize = wt.datagrams.maxDatagramSize;
      void (async () => {
        const r = wt.datagrams.readable.getReader();
        for (;;) {
          const { value, done } = await r.read();
          if (done) return;
          on(value);
        }
      })().catch(() => undefined);
      return async () => (await wt.createUnidirectionalStream()).getWriter().write(new TextEncoder().encode(ask));
    });
    await attempt('Data channel, unordered, no retransmission', async (on) => {
      const signal = new WebSocket('ws://10.231.0.2:5000');
      await new Promise((r, j) => ((signal.onopen = r), (signal.onerror = () => j(new Error('refused')))));
      const pc = new RTCPeerConnection();
      const dc = pc.createDataChannel('probe', { ordered: false, maxRetransmits: 0 });
      dc.binaryType = 'arraybuffer';
      dc.onmessage = (e) => on(e.data);
      pc.onicecandidate = (e) => e.candidate?.candidate && signal.send(JSON.stringify({ candidate: e.candidate.candidate, mid: e.candidate.sdpMid }));
      signal.onmessage = async (m) => {
        const s = JSON.parse(m.data);
        if (s.sdp) await pc.setRemoteDescription({ sdp: s.sdp, type: s.type });
        else await pc.addIceCandidate({ candidate: s.candidate, sdpMid: s.mid });
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      signal.send(JSON.stringify({ sdp: offer.sdp, type: offer.type }));
      await new Promise((r) => (dc.onopen = r));
      const stats = [...(await pc.getStats()).values()];
      const pair = stats.find((s) => s.type === 'candidate-pair' && s.nominated);
      const remote = stats.find((s) => s.id === pair?.remoteCandidateId);
      notes['data channel server address'] = remote ? `${remote.address}:${remote.port}` : null;
      return () => dc.send(ask);
    });
    for (const start of starts) await start();
    await new Promise((r) => setTimeout(r, seconds * 1000 + 3000));
    const q = (xs, p) => (xs.length ? Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] * 10) / 10 : null);
    return { seconds, bytes, notes, rows: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, { sent: count, deliveredPct: Math.round((1000 * v.seen.size) / count) / 10, gapP99: q(v.gaps, 0.99), gapMax: q(v.gaps, 1) }])) };
  },
  { hash, seconds, count: Math.round(seconds * 30), bytes: Number(bytesText) },
);
console.log(JSON.stringify(result, null, 1));
await browser.close();
process.exit(0);
