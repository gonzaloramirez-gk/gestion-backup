import { PALETTE } from "./theme";

// Una trama asimétrica de 192 px no parece retroceder cuando el carril
// avanza hasta 32 px por paso, incluso al presentar uno de cada dos pasos.
const TRACK_MARKS = [12, 40, 24, 116];
const TRACK_MARKS_PERIOD = TRACK_MARKS.reduce((sum, length) => sum + length, 0);

/** Suelo neutro con línea de progreso animada. Sin decoración kawaii. */
export class Ground {
  private canvas: HTMLCanvasElement;
  private offset = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  get groundY(): number {
    return this.canvas.height - 40;
  }

  update(speed: number): void {
    this.offset = (this.offset + speed) % TRACK_MARKS_PERIOD;
  }

  draw(ctx: CanvasRenderingContext2D, ahead = 0): void {
    const { canvas } = this;
    const gy = this.groundY;

    ctx.fillStyle = PALETTE.ground;
    ctx.fillRect(0, gy, canvas.width, canvas.height - gy);

    ctx.strokeStyle = PALETTE.groundLine;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(canvas.width, gy);
    ctx.stroke();

    ctx.strokeStyle = PALETTE.groundDash;
    ctx.lineWidth = 1;
    ctx.setLineDash(TRACK_MARKS);
    ctx.lineDashOffset = -((this.offset + ahead) % TRACK_MARKS_PERIOD);
    ctx.beginPath();
    ctx.moveTo(0, gy + 8);
    ctx.lineTo(canvas.width, gy + 8);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  resize(): void {
    // Sin elementos relativos al ancho; se mantiene por compatibilidad con Game.
  }
}
