/**
 * Compression of server-to-client frames (permessage-deflate), in a module of its own so importing it starts nothing.
 *
 * With context takeover a snapshot is mostly the one before it, so a 1.6 to 1.8 KB snapshot goes as about 320 bytes
 * (docs/multiplayer-congestion.md#bandwidth, `npm run lab:bandwidth`). A 13-bit window holds the previous snapshot or two and
 * keeps each connection's compressor to about 100 KiB (15 bits: 260 KiB, for 6.4 times instead of 5.2). Small frames go
 * uncompressed. The client's window is left to the client: requiring a size would refuse compression to a browser that does
 * not offer one.
 */
export const DEFLATE: { serverMaxWindowBits: number; zlibDeflateOptions: { level: number; memLevel: number }; threshold: number } = {
  serverMaxWindowBits: 13,
  zlibDeflateOptions: { level: 3, memLevel: 7 },
  threshold: 256,
};
