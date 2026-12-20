// Research only (never deployed): ranked verification inside workerd three ways, for ../harness/workerd-bench.mjs.
//   POST /ts      body -> JSON.parse -> live src/replay verifyReplay (what the production Worker runs today, minus the engine registry)
//   POST /frozen  body -> JSON.parse -> frozen server/rules/1.2.0/engine.mjs verifyReplay (the production code path)
//   POST /read, /parse: baselines (body received; body received and JSON.parse'd)
//   POST /wasm    body bytes -> the Rust verifier compiled to WebAssembly (parse, validate, simulate and serialise all inside WASM)
// Each returns the verdict JSON. In-isolate clocks do not advance during CPU work, so timing is done from outside.
import { verifyReplay as liveVerify } from '../../../src/replay/verifier';
import { verifyReplay as frozenVerify } from '../../../server/rules/1.2.0/engine.mjs';
import hhModule from '../target/wasm32-unknown-unknown/release/hh_wasm.wasm';

interface Hh {
  memory: WebAssembly.Memory;
  hh_alloc(n: number): number;
  hh_free(p: number, n: number): void;
  hh_out_ptr(): number;
  hh_out_len(): number;
  verify_replay(p: number, n: number, maxTicks: number, requireGameOver: number, timeLimit: number, presentation: number): number;
}
// One instance per isolate, made on first use (module-scope instantiation counts against startup).
let hh: Hh | null = null;
const decoder = new TextDecoder();

function opts(url: URL) {
  const limit = Number(url.searchParams.get('limit') ?? 72000);
  return { maxTicks: limit, requireGameOver: true, ...(url.searchParams.has('timeLimit') ? { timeLimitTicks: limit } : {}) };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const o = opts(url);
    // Baselines: receiving the body only, and receiving + JSON.parse (what precedes the TypeScript verifier).
    if (url.pathname === '/read') return new Response(String((await request.arrayBuffer()).byteLength));
    if (url.pathname === '/parse') return new Response(String(Object.keys(JSON.parse(await request.text())).length));
    if (url.pathname === '/ts') return new Response(JSON.stringify(liveVerify(JSON.parse(await request.text()), o)));
    if (url.pathname === '/frozen') return new Response(JSON.stringify(frozenVerify(JSON.parse(await request.text()), o)));
    if (url.pathname === '/wasm') {
      const bytes = new Uint8Array(await request.arrayBuffer());
      hh ??= new WebAssembly.Instance(hhModule, {}).exports as unknown as Hh;
      const p = hh.hh_alloc(bytes.length);
      new Uint8Array(hh.memory.buffer, p, bytes.length).set(bytes);
      hh.verify_replay(p, bytes.length, o.maxTicks, 1, 'timeLimitTicks' in o ? o.maxTicks : -1, 1);
      hh.hh_free(p, bytes.length);
      const out = decoder.decode(new Uint8Array(hh.memory.buffer, hh.hh_out_ptr(), hh.hh_out_len()));
      return new Response(out);
    }
    return new Response('POST /ts, /frozen or /wasm', { status: 404 });
  },
};
