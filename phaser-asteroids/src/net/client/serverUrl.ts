/** The multiplayer server's default port (see multiplayer/server.ts). */
export const DEFAULT_MP_PORT = 8790;
export const MP_PATH = '/mp';

interface PlaceLike {
  protocol: string;
  hostname: string;
  search: string;
}

/** Build-time server address (`VITE_MP_URL=wss://play.example.com/mp npm run build`), if the build was given one. */
function builtInUrl(): string | undefined {
  const env = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
  const url = env?.VITE_MP_URL;
  return typeof url === 'string' && url ? url : undefined;
}

function isDev(): boolean {
  const env = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
  return env?.DEV === true;
}

/**
 * Where to connect: `?mp=ws://...` on the page, else the build's `VITE_MP_URL`, else the page's own host on port 8790 (the
 * development and LAN setup: `npm run mp:server` next to `npm run dev`, or the server serving the build itself).
 *
 * A release build that has a server of its own (`VITE_MP_URL`) ignores `?mp=`: otherwise a link could send its players to any
 * server, which would see their names and room codes. Development builds, and builds with no server of their own (LAN, the
 * browser tests), still take it.
 */
export function multiplayerUrl(place: PlaceLike, built: string | undefined = builtInUrl(), dev: boolean = isDev()): string {
  const override = new URLSearchParams(place.search).get('mp');
  if (override && /^wss?:\/\//.test(override) && (dev || !built)) return override;
  if (built) return built;
  const scheme = place.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${place.hostname || '127.0.0.1'}:${DEFAULT_MP_PORT}${MP_PATH}`;
}

/**
 * Whether the title screen offers ONLINE. Always in development; in a release build only when it was built with a server address,
 * so a build with nowhere to connect shows exactly the single-player game it always did. `?online`, `?room=` or `?mp=` on the
 * page turn it on anyway (testing a server by hand, or following an invite link).
 */
export function onlineAvailable(search: string, built: string | undefined = builtInUrl(), dev: boolean = isDev()): boolean {
  const params = new URLSearchParams(search);
  return dev || !!built || params.has('online') || params.has('room') || params.has('mp');
}

/** An invite link: this page, with `?room=CODE` (and the same server override, if any). */
export function inviteLink(href: string, code: string): string {
  const url = new URL(href);
  const keep = url.searchParams.get('mp');
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', code);
  if (keep) url.searchParams.set('mp', keep);
  return url.toString();
}
