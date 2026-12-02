import type { RefObject } from 'react';
import type { GameConfig } from './config';
import { RUNNER_TUNING, bossLevelForScore, difficultyAt } from './config';
import { Dino } from './Dino';
import { Ground } from './Ground';
import { InputHandler } from './InputHandler';
import { ObstacleManager } from './ObstacleManager';
import { PowerUpManager } from './PowerUpManager';
import { BossManager } from './BossManager';
import { ParticleSystem } from './ParticleSystem';
import { SoundManager } from './SoundManager';
import { DayNightCycle } from './DayNightCycle';
import { checkAABB } from './utils';
import { PALETTE } from './theme';

export type GameState = 'idle' | 'running' | 'gameover' | 'paused' | 'boss';

export class Game {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private configRef: RefObject<GameConfig>;
  private rafId: number | null = null;
  private lastTs = 0;

  // State
  state: GameState = 'idle';
  score = 0;
  highScore = 0;
  private frame = 0;
  private speed = 6;
  private slowMoActive = false;
  private starActive = false;
  private crouching = false;
  private flashFrames = 0;
  private lastMilestone = 0;
  private nextBossScore = RUNNER_TUNING.bossEvery;

  // Entities
  private dino!: Dino;
  private ground!: Ground;
  private obstacleManager!: ObstacleManager;
  private powerUpManager!: PowerUpManager;
  private bossManager!: BossManager;
  private particles!: ParticleSystem;
  private sound: SoundManager;
  private dayNight!: DayNightCycle;
  private input!: InputHandler;

  // Callbacks
  private onScoreChange: (score: number) => void;
  private onStateChange: (state: GameState) => void;
  private resizeObserver: ResizeObserver;

  constructor(
    canvas: HTMLCanvasElement,
    configRef: RefObject<GameConfig>,
    onScoreChange: (score: number) => void,
    onStateChange: (state: GameState) => void
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.configRef = configRef;
    this.onScoreChange = onScoreChange;
    this.onStateChange = onStateChange;
    this.sound = new SoundManager();

    this.highScore = 0;

    this.resizeCanvas();
    this.initEntities();

    this.resizeObserver = new ResizeObserver(() => {
      this.resizeCanvas();
      this.onResize();
    });
    this.resizeObserver.observe(canvas);

    this.input = new InputHandler(this.handleAction.bind(this), (down) => {
      this.crouching = down;
      this.dino.setCrouching(down);
    });
    this.drawIdleScreen();
  }

  private get groundY(): number {
    return this.canvas.height - 40;
  }

  private resizeCanvas(): void {
    this.canvas.width = this.canvas.offsetWidth || 800;
    this.canvas.height = Math.min(520, Math.max(180, Math.floor(this.canvas.width * 0.32)));
  }

  private onResize(): void {
    this.ground?.resize();
    this.dayNight?.resize();
    this.dino?.setGroundY(this.groundY);
  }

  private initEntities(): void {
    this.particles = new ParticleSystem();
    this.ground = new Ground(this.canvas);
    this.dayNight = new DayNightCycle(this.canvas);
    this.dino = new Dino(this.groundY, this.configRef);
    this.obstacleManager = new ObstacleManager(this.canvas, this.configRef);
    this.powerUpManager = new PowerUpManager(this.canvas);
    this.bossManager = new BossManager(this.canvas, this.particles);

    this.powerUpManager.onShield = () => {
      this.dino.activateShield();
      this.sound.powerUp();
      this.particles.powerUpCollect(this.dino.x + 22, this.dino.y);
    };
    this.powerUpManager.onSlowMo = (active) => {
      this.slowMoActive = active;
      if (active) this.sound.powerUp();
    };
    this.powerUpManager.onStar = (active) => {
      this.starActive = active;
      if (active) this.sound.powerUp();
    };

    this.bossManager.onBossArrive = () => {
      this.sound.bossArrive();
      this.state = 'boss';
      this.onStateChange(this.state);
    };
    this.bossManager.onBossDefeat = (bonus) => {
      this.score += bonus;
      this.sound.bossDefeat();
      this.state = 'running';
      this.onStateChange(this.state);
    };
  }

  start(): void {
    this.tick = this.tick.bind(this);
    this.rafId = requestAnimationFrame(this.tick);
  }

  private handleAction(): void {
    if (this.state === 'idle') {
      this.startGame();
    } else if (this.state === 'running' || this.state === 'boss') {
      this.dino.jump();
      this.sound.jump();
      this.particles.dustPuff(this.dino.x + 10, this.dino.y + this.dino.h);
    }
    // gameover: lo decide el shell (Reintentar/Volver y límite de intentos).
  }

  private startGame(): void {
    this.score = 0;
    this.frame = 0;
    this.speed = difficultyAt(0).speed;
    this.slowMoActive = false;
    this.starActive = false;
    this.crouching = false;
    this.flashFrames = 0;
    this.lastMilestone = 0;
    this.nextBossScore = RUNNER_TUNING.bossEvery;

    this.dino = new Dino(this.groundY, this.configRef);
    this.obstacleManager.reset();
    this.powerUpManager.reset();
    this.bossManager.reset();
    this.particles = new ParticleSystem();

    // Re-wire power-up callbacks after new powerup manager
    this.powerUpManager.onShield = () => {
      this.dino.activateShield();
      this.sound.powerUp();
      this.particles.powerUpCollect(this.dino.x + 22, this.dino.y);
    };
    this.powerUpManager.onSlowMo = (active) => {
      this.slowMoActive = active;
      if (active) this.sound.powerUp();
    };
    this.powerUpManager.onStar = (active) => {
      this.starActive = active;
      if (active) this.sound.powerUp();
    };

    // Re-wire boss callbacks after new BossManager
    this.bossManager.onBossArrive = () => {
      this.sound.bossArrive();
      this.state = 'boss';
      this.onStateChange(this.state);
    };
    this.bossManager.onBossDefeat = (bonus) => {
      this.score += bonus;
      this.onScoreChange(this.score);
      this.sound.bossDefeat();
      this.state = 'running';
      this.onStateChange(this.state);
    };

    this.state = 'running';
    this.onStateChange(this.state);
  }

  setHighScore(score: number): void {
    this.highScore = score;
  }

  pause(): void {
    if (this.state === 'running' || this.state === 'boss') {
      this.state = 'paused';
      this.onStateChange(this.state);
    }
  }

  resume(): void {
    if (this.state === 'paused') {
      this.state = 'running';
      this.onStateChange(this.state);
    }
  }

  private tick(timestamp: number): void {
    const dt = timestamp - this.lastTs;
    this.lastTs = timestamp;
    // Skip huge gaps (tab hidden)
    if (dt > 100) {
      this.rafId = requestAnimationFrame(this.tick);
      return;
    }

    this.update();
    this.draw();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private update(): void {
    if (this.state !== 'running' && this.state !== 'boss') return;

    this.frame++;

    // Speed and spawn density are a function of the score, not the clock.
    this.speed = difficultyAt(this.score).speed;
    const effectiveSpeed = this.slowMoActive ? this.speed * 0.5 : this.speed;

    // Score
    const multiplier = this.starActive ? 2 : 1;
    this.score += multiplier * RUNNER_TUNING.scorePerFrame;
    this.onScoreChange(Math.floor(this.score));

    // Milestone check
    const scoreInt = Math.floor(this.score);
    if (scoreInt > 0 && scoreInt % 100 === 0 && scoreInt !== this.lastMilestone) {
      this.lastMilestone = scoreInt;
      this.flashFrames = 10;
      this.sound.milestone();
      this.particles.scoreSparkle(this.canvas.width / 2, this.canvas.height / 2);
    }

    // Boss every 400 points, up to level 4.
    if (scoreInt >= this.nextBossScore && !this.bossManager.isActive) {
      const level = bossLevelForScore(this.nextBossScore);
      this.nextBossScore += RUNNER_TUNING.bossEvery;
      this.bossManager.startBoss(level);
      this.obstacleManager.reset(scoreInt); // clear obstacles during boss
    }

    if (this.flashFrames > 0) this.flashFrames--;

    // Update entities
    this.dayNight.update();
    this.ground.update(effectiveSpeed);

    const prevGrounded = this.dino.grounded;
    this.dino.setCrouching(this.crouching);
    this.dino.update();

    if (!prevGrounded && this.dino.grounded) {
      this.sound.land();
      this.particles.landThud(this.dino.x + 10, this.dino.y + this.dino.h);
    }

    if (!this.bossManager.isActive) {
      this.obstacleManager.update(effectiveSpeed, false, scoreInt);
    } else {
      this.bossManager.update(effectiveSpeed);
    }

    this.powerUpManager.update(effectiveSpeed);
    this.particles.update();

    // Collision detection
    this.checkCollisions();
  }

  private checkCollisions(): void {
    const dinoBounds = this.dino.getBounds();

    // Obstacles
    for (const obs of this.obstacleManager.obstacles) {
      if (checkAABB(dinoBounds, obs.getBounds())) {
        if (!this.dino.consumeShield()) {
          this.triggerGameOver();
          return;
        }
      }
    }

    // Boss
    const bossBounds = this.bossManager.getBounds();
    if (bossBounds && checkAABB(dinoBounds, bossBounds)) {
      if (!this.dino.consumeShield()) {
        this.triggerGameOver();
        return;
      }
    }

    // Boss hazards (jump/crouch obstacles invoked by the boss)
    for (const hazard of this.bossManager.getHazardBounds()) {
      if (checkAABB(dinoBounds, hazard)) {
        if (!this.dino.consumeShield()) {
          this.triggerGameOver();
          return;
        }
      }
    }

    // Power-ups
    this.powerUpManager.checkCollision(dinoBounds);
  }

  private triggerGameOver(): void {
    this.crouching = false;
    this.dino.setCrouching(false);
    this.dino.state = "hit";
    this.state = 'gameover';
    this.sound.gameOver();
    this.particles.hitDebris(this.dino.x + 22, this.dino.y + 26);

    const scoreInt = Math.floor(this.score);
    if (scoreInt > this.highScore) this.highScore = scoreInt;
    this.onStateChange(this.state);
  }

  private draw(): void {
    const { ctx, canvas } = this;

    // Background
    this.dayNight.drawBackground(ctx);

    // Ground
    this.ground.draw(ctx);

    // Particles (behind dino)
    this.particles.draw(ctx);

    // Obstacles
    this.obstacleManager.draw(ctx);

    // Boss
    this.bossManager.draw(ctx);

    // Power-ups
    this.powerUpManager.draw(ctx);

    // Dino
    this.dino.draw(ctx);

    // Flash overlay
    if (this.flashFrames > 0) {
      ctx.fillStyle = `rgba(255,255,255,${this.flashFrames * 0.06})`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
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
    const { ctx, canvas } = this;
    ctx.fillStyle = 'rgba(15,23,42,0.72)';
    const bw = 240, bh = 46;
    const bx = canvas.width / 2 - bw / 2;
    const by = canvas.height / 2 - bh / 2 + 10;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 12);
    ctx.fill();
    ctx.fillStyle = PALETTE.text;
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Espacio / tocar para empezar', canvas.width / 2, by + bh / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  private drawGameOverOverlay(): void {
    const { ctx, canvas } = this;
    ctx.fillStyle = 'rgba(15,23,42,0.78)';
    const bw = 240, bh = 72;
    const bx = canvas.width / 2 - bw / 2;
    const by = canvas.height / 2 - bh / 2;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 14);
    ctx.fill();

    ctx.fillStyle = PALETTE.danger;
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Partida terminada', canvas.width / 2, by + 24);

    ctx.fillStyle = PALETTE.text;
    ctx.font = '13px sans-serif';
    ctx.fillText('Reintentar o Volver', canvas.width / 2, by + 52);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  destroy(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver.disconnect();
    this.input.destroy();
  }
}
