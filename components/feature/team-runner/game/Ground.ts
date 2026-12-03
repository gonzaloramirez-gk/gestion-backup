import { PALETTE } from "./theme";
import type { Viewport } from "./viewport";

// Una trama asimétrica de 192 px no parece retroceder cuando el carril
// avanza hasta 32 px por paso, incluso al presentar uno de cada dos pasos.
const TRACK_MARKS = [12, 40, 24, 116];
const TRACK_MARKS_PERIOD = TRACK_MARKS.reduce((sum, length) => sum + length, 0);

/** Suelo neutro con línea de progreso animada. Sin decoración kawaii. */
export class Ground {
  private offset = 0;

  constructor(private readonly viewport: Viewport) {}

  get groundY(): number {
    return this.viewport.height - 40;
  }

  update(speed: number): void {
    this.offset = (this.offset + speed) % TRACK_MARKS_PERIOD;
  }

  draw(ctx: CanvasRenderingContext2D, ahead = 0): void {
    const { width, height } = this.viewport;
    const gy = this.groundY;

    ctx.fillStyle = PALETTE.ground;
    ctx.fillRect(0, gy, width, height - gy);

    ctx.strokeStyle = PALETTE.groundLine;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
    ctx.stroke();

    ctx.strokeStyle = PALETTE.groundDash;
    ctx.lineWidth = 1;
    ctx.setLineDash(TRACK_MARKS);
    ctx.lineDashOffset = -((this.offset + ahead) % TRACK_MARKS_PERIOD);
    ctx.beginPath();
    ctx.moveTo(0, gy + 8);
    ctx.lineTo(width, gy + 8);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  resize(): void {
    // Sin elementos relativos al ancho; se mantiene por compatibilidad con Game.
  }
}
