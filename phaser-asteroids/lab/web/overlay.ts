/** Draws where things are according to the server, the prediction and the renderer, on a canvas laid over the game's. */
import { PLAYER_RADIUS, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import type { Interpolator, PlacementMode } from '../../src/net/client/interpolation';
import type { OnlineFrame } from '../../src/net/client/onlineGame';
import type { OverlayKind } from '../shared/commands';
import type { ToPage } from '../shared/messages';

export type Truth = Extract<ToPage, { t: 'truth' }>;

export const OVERLAY_COLOR: Record<OverlayKind, string> = { predicted: '#3dff7f', authoritative: '#ff4d4d', rendered: '#ffffff', interp: '#7fd4ff' };
/** `interp`: how each remote thing is placed. Between two snapshots is left unmarked. */
const MODE_COLOR: Record<Exclude<PlacementMode, 'interp'>, string> = { extrap: '#ffa64d', held: '#ff4d4d', behind: '#c77dff' };

export class Overlay {
  private readonly canvas = document.createElement('canvas');

  constructor() {
    this.canvas.style.cssText = 'position:fixed;pointer-events:none;z-index:5';
    this.canvas.width = SCREEN_WIDTH;
    this.canvas.height = SCREEN_HEIGHT;
    document.body.appendChild(this.canvas);
  }

  draw(
    game: HTMLCanvasElement,
    kinds: Record<OverlayKind, boolean>,
    frame: OnlineFrame | null,
    predicted: { x: number; y: number } | null,
    truth: Truth | null,
    interpolator: Interpolator | null = null,
  ): void {
    const any = kinds.predicted || kinds.authoritative || kinds.rendered || kinds.interp;
    this.canvas.style.display = any ? 'block' : 'none';
    const ctx = this.canvas.getContext('2d');
    if (!any || !ctx) return;
    const box = game.getBoundingClientRect();
    Object.assign(this.canvas.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
    ctx.clearRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
    ctx.lineWidth = 2;
    ctx.font = '18px monospace';

    const circle = (x: number, y: number, r: number, color: string, dash: number[] = []): void => {
      ctx.strokeStyle = color;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    };

    if (kinds.authoritative && truth) {
      for (const [, x, y, r] of truth.ast) circle(x, y, r + 1, OVERLAY_COLOR.authoritative, [4, 4]);
      for (const [n, x, y] of truth.ships) {
        circle(x, y, PLAYER_RADIUS + 4, OVERLAY_COLOR.authoritative);
        const drawn = frame?.ships.find((s) => s.playerNumber === n);
        if (!drawn) continue;
        const gap = Math.hypot(drawn.drawX - x, drawn.drawY - y);
        ctx.strokeStyle = '#ffd24d';
        ctx.beginPath();
        ctx.moveTo(drawn.drawX, drawn.drawY);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.fillStyle = '#ffd24d';
        ctx.fillText(`${gap.toFixed(0)}px`, x + 26, y + 6);
      }
    }
    if (kinds.rendered && frame) {
      ctx.fillStyle = OVERLAY_COLOR.rendered;
      for (const s of frame.ships) if (s.lives > 0) ctx.fillRect(s.drawX - 3, s.drawY - 3, 6, 6);
      for (const a of frame.world.asteroids) ctx.fillRect(a.position.x - 2, a.position.y - 2, 4, 4);
    }
    if (kinds.predicted && predicted) circle(predicted.x, predicted.y, PLAYER_RADIUS + 9, OVERLAY_COLOR.predicted);
    const info = interpolator?.info;
    if (kinds.interp && info) {
      // Each remote thing not simply between two snapshots, by how it is placed; a smoothing correction still being faded out
      // as a dashed ring of its size.
      for (const e of info.entities ?? []) {
        const r = e.kind === 'ship' ? PLAYER_RADIUS + 14 : e.kind === 'asteroid' ? 12 : 7;
        if (e.mode !== 'interp') circle(e.x, e.y, r, MODE_COLOR[e.mode]);
        if (e.offsetPx > 1) circle(e.x, e.y, Math.min(e.offsetPx, 200), OVERLAY_COLOR.interp, [3, 5]);
      }
      const ms = (ticks: number): string => ((ticks * 1000) / 60).toFixed(0);
      const lines = [
        `interp ${interpolator.strategyName}`,
        `delay ${ms(info.delayTicks)} ms (wants ${ms(info.targetDelayTicks)})`,
        info.beyondTicks > 0 ? `UNDERRUN +${ms(info.beyondTicks)} ms past newest` : `buffered ${ms(info.newestTick - info.renderTick)} ms`,
        `smoothing ${info.smoothingPx.toFixed(0)} px${info.lagMs > 0 ? `, behind ${info.lagMs.toFixed(0)} ms` : ''}`,
      ];
      ctx.textAlign = 'left';
      lines.forEach((line, i) => {
        ctx.fillStyle = i === 2 && info.beyondTicks > 0 ? MODE_COLOR.held : OVERLAY_COLOR.interp;
        ctx.fillText(line, 12, 30 + i * 22);
      });
      let x = 12;
      for (const [mode, color] of Object.entries(MODE_COLOR)) {
        ctx.fillStyle = color;
        ctx.fillText(mode, x, 30 + lines.length * 22);
        x += ctx.measureText(mode).width + 16;
      }
    }

    let y = SCREEN_HEIGHT - 14;
    for (const kind of ['rendered', 'authoritative', 'predicted'] as const) {
      if (!kinds[kind]) continue;
      ctx.fillStyle = OVERLAY_COLOR[kind];
      ctx.textAlign = 'right';
      ctx.fillText(kind === 'predicted' ? 'predicted (own ship)' : kind, SCREEN_WIDTH - 12, y);
      ctx.textAlign = 'left';
      y -= 22;
    }
  }
}
