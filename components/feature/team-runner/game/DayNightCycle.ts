import { lerpColor } from "./utils";
import { PALETTE } from "./theme";

/** Ciclo día/noche simplificado: solo gradiente, sin luna, sol ni estrellas. */
export class DayNightCycle {
  private frame = 0;
  private isNight = false;
  private transitionT = 0;
  private canvas: HTMLCanvasElement;

  private readonly CYCLE_LENGTH = 700;
  private readonly TRANSITION_FRAMES = 80;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  update(): void {
    this.frame++;
    if (this.frame > 0 && this.frame % this.CYCLE_LENGTH === 0) this.isNight = !this.isNight;
    const phaseFrame = this.frame % this.CYCLE_LENGTH;
    if (phaseFrame < this.TRANSITION_FRAMES) {
      this.transitionT = this.isNight
        ? phaseFrame / this.TRANSITION_FRAMES
        : 1 - phaseFrame / this.TRANSITION_FRAMES;
    } else {
      this.transitionT = this.isNight ? 1 : 0;
    }
  }

  drawBackground(ctx: CanvasRenderingContext2D): void {
    const { canvas } = this;
    const top = lerpColor(PALETTE.skyTop, PALETTE.nightTop, this.transitionT);
    const bottom = lerpColor(PALETTE.skyBottom, PALETTE.nightBottom, this.transitionT);
    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height * 0.85);
    grad.addColorStop(0, top);
    grad.addColorStop(1, bottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  get nightAmount(): number {
    return this.transitionT;
  }

  resize(): void {
    // El gradiente no depende del tamaño.
  }
}
