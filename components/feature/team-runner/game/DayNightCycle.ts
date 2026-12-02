import { lerpColor } from "./utils";
import { PALETTE } from "./theme";

/** Ciclo día/noche simplificado: solo gradiente, sin luna, sol ni estrellas. */
export class DayNightCycle {
  private frame = 0;
  private transitionT = 0;
  private gradient: CanvasGradient | null = null;
  private gradientPhase = -1;
  private canvas: HTMLCanvasElement;

  private readonly CYCLE_LENGTH = 700;
  private readonly TRANSITION_FRAMES = 80;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  update(): void {
    this.frame++;
    const cycle = Math.floor(this.frame / this.CYCLE_LENGTH);
    if (cycle === 0) return;
    const progress = Math.min(1, (this.frame % this.CYCLE_LENGTH) / this.TRANSITION_FRAMES);
    this.transitionT = cycle % 2 === 1 ? progress : 1 - progress;
  }

  drawBackground(ctx: CanvasRenderingContext2D): void {
    const { canvas } = this;
    if (!this.gradient || this.gradientPhase !== this.transitionT) {
      this.gradientPhase = this.transitionT;
      const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height * 0.85);
      gradient.addColorStop(0, lerpColor(PALETTE.skyTop, PALETTE.nightTop, this.transitionT));
      gradient.addColorStop(1, lerpColor(PALETTE.skyBottom, PALETTE.nightBottom, this.transitionT));
      this.gradient = gradient;
    }
    ctx.fillStyle = this.gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  get nightAmount(): number {
    return this.transitionT;
  }

  resize(): void {
    this.gradient = null;
  }
}
