import type { RefObject } from 'react';
import type { GameConfig } from './config';
import { BOSS_LEVELS, RUNNER_TUNING } from './config';
import { createRng, dailySeed } from './rng';
import type { Rng } from './rng';
import type { BossLevel } from './config';
import { Dino } from './Dino';
import { Ground } from './Ground';
import { InputHandler } from './InputHandler';
import { ObstacleManager } from './ObstacleManager';
import { BossManager } from './BossManager';
import { ParticleSystem } from './ParticleSystem';
import { SoundManager } from './SoundManager';
import { DayNightCycle } from './DayNightCycle';
import { hitsRunner, MIN_TRACK_WIDTH, trackSpeed, type TrackStep } from './lane';
import { PALETTE } from './theme';
import { canvasPixelScale, type Viewport } from './viewport';

export type GameState = 'idle' | 'running' | 'gameover' | 'paused' | 'boss';

const STEP_MS = 1000 / 60;
// Una presentación por refresco hasta 144 Hz. El margen absorbe jitter del
// reloj; en 240 Hz pintamos uno de cada dos, no una secuencia irregular.
const MIN_PAINT_INTERVAL_MS = 1000 / 160;
const CLOCK_EPSILON_MS = 1e-8;
const BOSS_INTERMISSION = 180;
const JUMP_BUFFER_STEPS = 6; // 100 ms de simulación, sin depender del refresco de pantalla.

export class Game {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private configRef: RefObject<GameConfig>;
  private rafId: number | null = null;
  private lastTs: number | null = null;
  private stepBudget = 0;
  private nextPaintTs: number | null = null;

  // State
  state: GameState = 'idle';
  score = 0;
  highScore = 0;
  private lastScoreSent = 0;
  private crouching = false;
  private bufferedJump = 0;
  private flashFrames = 0;
  private hitFlash = 0;
  private lastMilestone = 0;
  private nextBoss = 0;
  private bossIntermission = 0;
  private speedLimitWidth = 800;
  /** Dimensiones lógicas (CSS px) del juego. El backing store puede ser mayor. */
  private viewport: Viewport = { width: 800, height: 320 };

  // Entities
  private dino!: Dino;
  private ground!: Ground;
  private obstacleManager!: ObstacleManager;
  private bossManager!: BossManager;
  private particles!: ParticleSystem;
  private sound: SoundManager;
  private dayNight!: DayNightCycle;
  private input!: InputHandler;

  // Callbacks
  private onScoreChange: (score: number) => void;
  private onStateChange: (state: GameState) => void;
  private onBossLevel?: (level: BossLevel | null) => void;

  // Options
  private reducedMotion: boolean;
  private muted: boolean;
  private rng: Rng;
  private resizeObserver: ResizeObserver;

  constructor(
    canvas: HTMLCanvasElement,
    configRef: RefObject<GameConfig>,
    onScoreChange: (score: number) => void,
    onStateChange: (state: GameState) => void,
    options?: {
      seed?: string;
      reducedMotion?: boolean;
      muted?: boolean;
      onBossLevel?: (level: BossLevel | null) => void;
    },
  ) {
    this.canvas = canvas;
    // El cielo ya cubre el canvas con un gradiente opaco en cada cuadro.
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.configRef = configRef;
    this.onScoreChange = onScoreChange;
    this.onStateChange = onStateChange;
    this.onBossLevel = options?.onBossLevel;
    this.reducedMotion = options?.reducedMotion ?? false;
    this.muted = options?.muted ?? false;
    this.rng = createRng(dailySeed(options?.seed ?? ''));
    this.sound = new SoundManager();
    this.sound.setMuted(this.muted);

    this.highScore = 0;

    this.resizeCanvas();
    this.initEntities();

    this.resizeObserver = new ResizeObserver(this.refreshViewport);
    this.resizeObserver.observe(canvas);
    // Cambiar de monitor/zoom puede modificar el DPR sin alterar el ancho CSS.
    if (typeof window !== 'undefined') window.addEventListener('resize', this.refreshViewport);

    this.input = new InputHandler(this.handleAction.bind(this), (down) => {
      if (this.state === 'gameover') return;
      this.crouching = down;
      if (down) this.bufferedJump = 0;
      this.dino.setCrouching(down);
    });
    this.tick = this.tick.bind(this);
    this.drawIdleScreen();
  }

  private get groundY(): number {
    return this.viewport.height - 40;
  }

  private readonly refreshViewport = () => {
    const previousGround = this.groundY;
    if (!this.resizeCanvas()) return;
    this.onResize(this.groundY - previousGround);
    if (this.state !== 'running' && this.state !== 'boss') this.draw(0);
  };

  private resizeCanvas(): boolean {
    // `clientWidth` = área de contenido (sin borde); el backing store se
    // agranda por devicePixelRatio, sin sobrerenderizar en pantallas grandes.
    const cssWidth = Math.max(MIN_TRACK_WIDTH, this.canvas.clientWidth || 800);
    const cssHeight = Math.min(520, Math.max(180, Math.floor(cssWidth * 0.32)));
    const deviceScale = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const dpr = canvasPixelScale(cssWidth, cssHeight, deviceScale);
    const pxWidth = Math.round(cssWidth * dpr);
    const pxHeight = Math.round(cssHeight * dpr);
    if (
      this.canvas.width === pxWidth &&
      this.canvas.height === pxHeight &&
      this.viewport.width === cssWidth &&
      this.viewport.height === cssHeight
    ) {
      return false;
    }
    this.canvas.width = pxWidth;
    this.canvas.height = pxHeight;
    this.viewport.width = cssWidth;
    this.viewport.height = cssHeight;
    this.viewport.scaleY = pxHeight / cssHeight;
    // Cambiar el tamaño del canvas resetea el contexto: reaplicamos la escala
    // (todo el dibujo sigue en px CSS) y la calidad de suavizado.
    const ctx = this.ctx;
    ctx.setTransform(pxWidth / cssWidth, 0, 0, pxHeight / cssHeight, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return true;
  }

  private onResize(groundDelta: number): void {
    // Expandir la ventana no acorta los huecos ya programados en esta partida.
    this.speedLimitWidth = Math.min(this.speedLimitWidth, this.viewport.width);
    this.ground?.resize();
    this.dayNight?.resize();
    this.dino?.setGroundY(this.groundY);
    this.obstacleManager?.shiftGround(groundDelta);
    this.bossManager?.shiftGround(groundDelta);
  }

  private initEntities(): void {
    this.particles = new ParticleSystem(!this.reducedMotion);
    this.ground = new Ground(this.viewport);
    this.dayNight = new DayNightCycle(this.viewport);
    this.dino = new Dino(this.groundY, this.configRef);
    this.obstacleManager = new ObstacleManager(this.viewport, this.configRef, this.rng);
    this.bossManager = new BossManager(this.viewport, this.particles);

    this.obstacleManager.onClear = () => {
      this.score += RUNNER_TUNING.obstacleClearBonus;
    };


    this.bossManager.onBossArrive = (level) => {
      this.sound.bossArrive();
      this.state = 'boss';
      this.onStateChange(this.state);
      this.onBossLevel?.(level);
    };
    this.bossManager.onBossDefeat = (bonus) => {
      this.score += bonus;
      this.bossIntermission = BOSS_INTERMISSION;
      this.obstacleManager.reset(this.score);
      this.sound.bossDefeat();
      this.state = 'running';
      this.onBossLevel?.(null);
      this.onStateChange(this.state);
    };
  }

  start(): void {
    this.ensureLoop();
  }

  /** Arranca el rAF si no está corriendo (idle/gameover lo detienen). */
  private ensureLoop(): void {
    if (this.rafId !== null) return;
    this.lastTs = null;
    this.nextPaintTs = null;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private handleAction(): void {
    if (this.state === 'idle') {
      this.startGame();
    } else if (this.state === 'running' || this.state === 'boss') {
      if (this.dino.grounded) this.tryJump();
      else if (!this.crouching) this.bufferedJump = JUMP_BUFFER_STEPS;
    }
    // gameover: lo decide el shell (Reintentar/Volver y límite de intentos).
  }

  private tryJump(): void {
    if (!this.dino.jump()) return;
    this.sound.jump();
    this.particles.dustPuff(this.dino.x + 10, this.dino.y + this.dino.h);
  }

  private startGame(): void {
    this.score = 0;
    this.lastScoreSent = 0;
    this.speedLimitWidth = this.viewport.width;
    this.stepBudget = 0;
    this.crouching = false;
    this.bufferedJump = 0;
    this.flashFrames = 0;
    this.lastMilestone = 0;
    this.nextBoss = 0;
    this.bossIntermission = 0;

    this.dino.reset();
    this.obstacleManager.reset();
    this.bossManager.reset();
    this.sound.prime();

    this.state = 'running';
    this.onStateChange(this.state);
    this.ensureLoop();
  }

  setHighScore(score: number): void {
    this.highScore = score;
  }

  setMuted(value: boolean): void {
    this.muted = value;
    this.sound.setMuted(value);
  }

  begin(): void {
    if (this.state === "idle") this.startGame();
  }

  pause(): void {
    if (this.state === 'running' || this.state === 'boss') {
      this.state = 'paused';
      this.bufferedJump = 0;
      this.onStateChange(this.state);
    }
  }

  resume(): void {
    if (this.state === 'paused') {
      this.state = this.bossManager.isActive ? 'boss' : 'running';
      this.stepBudget = 0;
      this.onStateChange(this.state);
      this.ensureLoop();
    }
  }

  private tick(timestamp: number): void {
    const dt = this.lastTs === null ? 0 : timestamp - this.lastTs;
    this.lastTs = timestamp;
    // La lógica corre a 60 Hz, independientemente del refresh del monitor.
    if (dt >= 0 && dt <= 100 && (this.state === 'running' || this.state === 'boss')) {
      this.stepBudget += dt;
      while (this.stepBudget + CLOCK_EPSILON_MS >= STEP_MS) {
        this.stepBudget -= STEP_MS;
        this.update();
      }
    } else if (this.state !== 'running' && this.state !== 'boss') {
      this.stepBudget = 0;
    }

    // El remanente se conserva tras una pausa del navegador: no retrocede
    // la imagen ni recuperamos de golpe el tiempo que la pestaña estuvo oculta.
    const playing = this.state === 'running' || this.state === 'boss';
    if (this.nextPaintTs === null || dt < 0 || dt > 100) this.nextPaintTs = timestamp;
    const paintOverdue = timestamp - this.nextPaintTs + CLOCK_EPSILON_MS;
    if (!playing || paintOverdue >= 0) {
      this.nextPaintTs = this.reducedMotion
        ? this.nextPaintTs + (Math.floor(paintOverdue / STEP_MS) + 1) * STEP_MS
        : timestamp + MIN_PAINT_INTERVAL_MS;
      const substep = playing ? Math.max(0, Math.min(1, this.stepBudget / STEP_MS)) : 0;
      this.draw(substep);
    }

    // Fuera de running/boss no hay animación: pintamos el último frame y
    // detenemos el rAF para no gastar CPU en idle/gameover/pausa.
    if (this.state === 'running' || this.state === 'boss') {
      this.rafId = requestAnimationFrame(this.tick);
    } else {
      this.rafId = null;
    }
  }

  private update(): void {
    if (this.state !== 'running' && this.state !== 'boss') return;

    const step: TrackStep = {
      score: this.score,
      speed: trackSpeed(this.score, this.speedLimitWidth),
      timeScale: 1,
    };
    const distance = step.speed * step.timeScale;
    this.score += RUNNER_TUNING.scorePerFrame * (this.bossManager.isActive ? 0.35 : 1);
    if (this.bossIntermission > 0) this.bossIntermission--;

    if (this.flashFrames > 0) this.flashFrames--;

    this.dayNight.update();
    this.ground.update(distance);

    const prevGrounded = this.dino.grounded;
    const wasCrouching = this.dino.state === "crouching";
    this.dino.setCrouching(this.crouching);
    this.dino.update(step.timeScale, step.speed);

    if (!prevGrounded && this.dino.grounded && this.bufferedJump > 0) {
      this.bufferedJump = 0;
      this.tryJump();
    } else if (!prevGrounded && this.dino.grounded) {
      this.sound.land();
      if (!this.reducedMotion) this.particles.landThud(this.dino.x + 10, this.dino.y + this.dino.h);
    } else if (this.bufferedJump > 0) {
      this.bufferedJump--;
    }

    const nextLevel = BOSS_LEVELS[this.nextBoss];
    const bossActive = this.bossManager.isActive;
    const bossReady = nextLevel && !bossActive && this.bossIntermission === 0
      && this.score >= nextLevel.level * RUNNER_TUNING.bossEvery;
    // Congelá los spawns, no los obstáculos ya anunciados. El jefe entra
    // con el carril libre, y nunca se solapan oleadas de los dos sistemas.
    this.obstacleManager.update(step, !bossActive && !bossReady);
    if (bossReady && !this.obstacleManager.hasPendingHazards && this.dino.grounded) {
      this.nextBoss++;
      this.bossManager.startBoss(nextLevel);
    }
    this.bossManager.update(step);

    if (!this.reducedMotion) this.particles.update();

    if (this.hitFlash > 0) this.hitFlash--;

    const scoreInt = Math.floor(this.score);
    const milestone = Math.floor(scoreInt / 100);
    if (milestone > this.lastMilestone) {
      this.lastMilestone = milestone;
      this.flashFrames = 10;
      this.sound.milestone();
      if (!this.reducedMotion) this.particles.scoreSparkle(this.viewport.width / 2, this.viewport.height / 2);
    }
    if (scoreInt !== this.lastScoreSent) {
      this.lastScoreSent = scoreInt;
      this.onScoreChange(scoreInt);
    }
    const levelStride = prevGrounded && this.dino.grounded && wasCrouching === this.crouching;
    this.checkCollisions(levelStride ? distance : 0);
  }

  private checkCollisions(groundTravel = 0): void {
    const hazards = this.bossManager.isActive
      ? this.bossManager.activeHazards
      : this.obstacleManager.obstacles;
    if (!hazards.length) return;
    const dinoBounds = this.dino.getBounds();
    for (const hazard of hazards) {
      const hit = this.bossManager.isActive
        ? hitsRunner(dinoBounds, hazard.getBounds())
        : hazard.hits(dinoBounds, groundTravel);
      if (!hit) continue;
      this.triggerGameOver();
      return;
    }
  }

  private triggerGameOver(): void {
    this.dino.state = "hit";
    this.state = 'gameover';
    this.hitFlash = 12;
    this.sound.gameOver();
    this.particles.hitDebris(this.dino.x + 22, this.dino.y + 26);

    const scoreInt = Math.floor(this.score);
    if (scoreInt > this.highScore) this.highScore = scoreInt;
    this.onStateChange(this.state);
  }

  private draw(substep = 0): void {
    const { ctx } = this;
    const { width, height } = this.viewport;
    // El remanente del reloj sólo mueve la presentación: no modifica
    // posiciones de simulación, hitboxes ni el puntaje.
    const ahead = substep > 0 ? substep * trackSpeed(this.score, this.speedLimitWidth) : 0;

    // Background
    this.dayNight.drawBackground(ctx);

    // Ground
    this.ground.draw(ctx, ahead);

    // Particles (behind dino)
    if (!this.reducedMotion) this.particles.draw(ctx);

    // Obstacles
    this.obstacleManager.draw(ctx, ahead);

    // Boss
    this.bossManager.draw(ctx, ahead);

    // Boss intro banner (first frames of entry)
    const boss = this.bossManager.currentBoss;
    if (boss?.phase === 'entry') {
      const alpha = Math.min(1, (width - boss.x) / 200);
      if (alpha > 0) {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = PALETTE.text;
        ctx.font = "bold 18px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${boss.level.label} · ${boss.level.style}`, width / 2, height * 0.2);
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.globalAlpha = 1;
      }
    }


    // Dino
    this.dino.draw(ctx, substep);

    // Flash overlay
    if (this.flashFrames > 0) {
      ctx.fillStyle = `rgba(255,255,255,${this.flashFrames * 0.06})`;
      ctx.fillRect(0, 0, width, height);
    }

    // Hit flash (shield absorb / damage)
    if (this.hitFlash > 0) {
      ctx.fillStyle = `rgba(100,180,255,${this.hitFlash * 0.025})`;
      ctx.fillRect(0, 0, width, height);
    }

    // State overlays
    if (this.state === 'gameover') {
      this.drawGameOverOverlay();
    } else if (this.state === 'idle') {
      this.drawIdleOverlay();
    }
  }

  private drawIdleScreen(): void {
    this.dayNight.drawBackground(this.ctx);
    this.ground.draw(this.ctx);
    this.dino.draw(this.ctx);
    this.drawIdleOverlay();
  }

  private drawIdleOverlay(): void {
    const { ctx } = this;
    const { width, height } = this.viewport;
    ctx.fillStyle = 'rgba(15,23,42,0.72)';
    const bw = 240, bh = 46;
    const bx = width / 2 - bw / 2;
    const by = height / 2 - bh / 2 + 10;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 12);
    ctx.fill();
    ctx.fillStyle = PALETTE.text;
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Espacio / tocar para empezar', width / 2, by + bh / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  private drawGameOverOverlay(): void {
    const { ctx } = this;
    const { width, height } = this.viewport;
    ctx.fillStyle = 'rgba(15,23,42,0.78)';
    const bw = 240, bh = 72;
    const bx = width / 2 - bw / 2;
    const by = height / 2 - bh / 2;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 14);
    ctx.fill();

    ctx.fillStyle = PALETTE.danger;
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Partida terminada', width / 2, by + 24);

    ctx.fillStyle = PALETTE.text;
    ctx.font = '13px sans-serif';
    ctx.fillText('Reintentar o Volver', width / 2, by + 52);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  destroy(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver.disconnect();
    if (typeof window !== 'undefined') window.removeEventListener('resize', this.refreshViewport);
    this.input.destroy();
    this.sound.destroy();
  }
}
