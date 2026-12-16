/** A lab page's connection to the lab server (not the game's). Reconnects by itself. */
import type { FromPage, ToPage } from '../shared/messages';

export function labLink(hello: Extract<FromPage, { t: 'hello' }>, onMessage: (m: ToPage) => void): (m: FromPage) => void {
  let socket: WebSocket | null = null;
  const open = (): void => {
    // Always by address: the client pages are served from pN.localhost so that each gets its own process.
    socket = new WebSocket(`ws://127.0.0.1:${window.location.port}/lab`);
    socket.onopen = () => socket?.send(JSON.stringify(hello));
    socket.onmessage = (ev) => onMessage(JSON.parse(ev.data as string) as ToPage);
    socket.onclose = () => setTimeout(open, 1000);
  };
  open();
  return (m) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m));
  };
}
