import type { RefObject } from "react";
import type { GameConfig } from "./config";
import { JUMP_PHYSICS, RUNNER_TUNING } from "./config";
import type { Bounds } from "./utils";
import { drawRoundRect } from "./utils";
import { PALETTE } from "./theme";
import { RUNNER_BODY } from "./lane";
import { isReady, loadPlayerSprites, RUN_FRAME_KEYS, type PlayerSprites } from "./sprites";

export type DinoState = "idle" | "jumping" | "crouching" | "hit";

/** Altura visual de referencia (run-01 recortado mide 425 px). */
const SPRITE_SCALE = 72 / 425;
const MIN_POSE_RATE = 12 / 60;
const MAX_POSE_RATE = 20 / 60;

/** Jugador: sprites de marca con fallback vectorial mientras cargan. */
export class Dino {
  x: number;
  y: number;
  w: number = RUNNER_BODY.w;
  h: number = RUNNER_BODY.h;
  vy = 0;
  grounded = true;
  state: DinoState = "idle";

  private groundY: number;
  private crouching = false;
  private runPhase = 0;
  private poseRate = MIN_POSE_RATE;
  private sprites: PlayerSprites;
  private configRef: RefObject<GameConfig>;
  private jumpVel: number = JUMP_PHYSICS.medium.jumpVel;
  private gravity: number = JUMP_PHYSICS.medium.gravity;

  constructor(groundY: number, configRef: RefObject<GameConfig>) {
    this.groundY = groundY;
    this.configRef = configRef;
    this.x = RUNNER_BODY.x;
    this.y = groundY - this.h;
    this.sprites = loadPlayerSprites();
    this.updatePhysicsFromConfig();
  }

  private updatePhysicsFromConfig(): void {
    const { difficulty } = this.configRef.current!;
    const preset = JUMP_PHYSICS[difficulty === "custom" ? "medium" : difficulty];
    this.jumpVel = preset.jumpVel;
    this.gravity = preset.gravity;
  }

  jump(): boolean {
    if (!this.grounded || this.crouching) return false;
    this.vy = this.jumpVel;
    this.grounded = false;
    this.state = "jumping";
    return true;
  }

  setCrouching(value: boolean): void {
    this.crouching = value;
  }

  private jumpDelta(timeScale: number): number {
    return this.vy * timeScale + this.gravity * timeScale * (timeScale + 1) / 2;
  }

  update(timeScale = 1, scrollSpeed: number = RUNNER_TUNING.startSpeed): void {
    this.updatePhysicsFromConfig();
    if (!this.grounded) {
      // Misma trayectoria que el paso entero; en slowmo se recorren medios pasos.
      this.y += this.jumpDelta(timeScale);
      this.vy += this.gravity * timeScale;
    }
    if (this.y >= this.groundY - this.h) {
      this.y = this.groundY - this.h;
      this.vy = 0;
      this.grounded = true;
      if (this.state === "jumping") this.state = "idle";
    }
    if (this.grounded && this.state !== "hit") {
      this.state = this.crouching ? "crouching" : "idle";
      if (!this.crouching) {
        const { startSpeed, maxSpeed } = RUNNER_TUNING;
        const pace = Math.min(1, Math.max(0, (scrollSpeed - startSpeed) / (maxSpeed - startSpeed)));
        this.poseRate = MIN_POSE_RATE + (MAX_POSE_RATE - MIN_POSE_RATE) * pace;
        this.runPhase = (this.runPhase + this.poseRate * timeScale) % (RUN_FRAME_KEYS.length * 2);
      }
    }
  }

  reset(): void {
    // Conservá las imágenes que empezaron a cargar en el lobby de partida.
    this.y = this.groundY - this.h;
    this.vy = 0;
    this.grounded = true;
    this.state = "idle";
    this.crouching = false;
    this.runPhase = 0;
    this.poseRate = MIN_POSE_RATE;
  }

  getBounds(): Bounds {
    const collisionH = this.crouching && this.grounded ? Math.round(this.h * 0.6) : this.h;
    return { x: this.x, y: this.y + this.h - collisionH, w: this.w, h: collisionH };
  }

  setGroundY(groundY: number): void {
    this.y += groundY - this.groundY;
    this.groundY = groundY;
  }

  draw(ctx: CanvasRenderingContext2D, substep = 0): void {
    // Al chocar, congelá la pose que produjo el contacto, no una carrera en el aire.
    const airborne = !this.grounded;
    const y = airborne && this.state !== "hit"
      ? Math.min(this.groundY - this.h, this.y + this.jumpDelta(substep))
      : this.y;
    const runPose = Math.floor(this.runPhase + (this.state === "hit" ? 0 : this.poseRate * substep));
    const key =
      airborne
        ? "jump"
        : this.crouching
          ? "crouch"
          : RUN_FRAME_KEYS[runPose % RUN_FRAME_KEYS.length];
    const image = this.sprites[key];
    if (isReady(image)) {
      const dw = Math.round(image.naturalWidth * SPRITE_SCALE);
      const dh = Math.round(image.naturalHeight * SPRITE_SCALE);
      ctx.drawImage(
        image,
        Math.round(this.x + this.w / 2 - dw / 2),
        Math.round(y + this.h - dh),
        dw,
        dh,
      );
      return;
    }

    if (key === "crouch") {
      // El fallback también debe agacharse mientras se descarga la pose.
      const { h } = this.getBounds();
      ctx.save();
      ctx.translate(0, this.groundY);
      ctx.scale(1, h / this.h);
      ctx.translate(0, -this.groundY);
      this.drawVector(ctx, false);
      ctx.restore();
    } else if (y !== this.y) {
      ctx.save();
      ctx.translate(0, y - this.y);
      this.drawVector(ctx, runPose % 2 === 1);
      ctx.restore();
    } else {
      this.drawVector(ctx, runPose % 2 === 1);
    }
  }

  private drawVector(ctx: CanvasRenderingContext2D, legToggle: boolean): void {
    const { x, y, w, h } = this;
    const color = this.configRef.current!.dinoColor;

    ctx.fillStyle = color;
    drawRoundRect(ctx, x + 4, y + 8, w - 8, h - 16, 8);
    ctx.fill();
    drawRoundRect(ctx, x + 10, y, w - 8, 32, 10);
    ctx.fill();
    ctx.fillRect(x + 10, y + 20, w - 16, 16);

    ctx.fillStyle = PALETTE.playerDark;
    drawRoundRect(ctx, x + 8, y + 22, w - 20, h - 34, 6);
    ctx.fill();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x + 4, y + h - 20);
    ctx.quadraticCurveTo(x - 14, y + h - 12, x - 8, y + h - 28);
    ctx.quadraticCurveTo(x - 4, y + h - 16, x + 4, y + h - 18);
    ctx.fill();

    this.drawLegs(ctx, color, legToggle);
    this.drawVisor(ctx);
  }

  private drawLegs(ctx: CanvasRenderingContext2D, color: string, legToggle: boolean): void {
    const { x, y, h } = this;
    ctx.fillStyle = color;
    if (this.grounded && this.state !== "hit") {
      const leg1Y = legToggle ? h - 4 : h - 2;
      const leg2Y = legToggle ? h - 2 : h - 4;
      ctx.fillRect(x + 12, y + h - 16, 10, leg1Y - (h - 16));
      ctx.fillRect(x + 24, y + h - 16, 10, leg2Y - (h - 16));
    } else {
      ctx.fillRect(x + 12, y + h - 16, 10, 16);
      ctx.fillRect(x + 24, y + h - 16, 10, 16);
    }
  }

  private drawVisor(ctx: CanvasRenderingContext2D): void {
    const { x, y } = this;
    ctx.fillStyle = PALETTE.skyTop;
    drawRoundRect(ctx, x + 13, y + 7, 24, 10, 4);
    ctx.fill();
    ctx.fillStyle = this.state === "hit" ? PALETTE.danger : PALETTE.accent;
    ctx.fillRect(x + 17, y + 11, 16, 2);
  }
}
