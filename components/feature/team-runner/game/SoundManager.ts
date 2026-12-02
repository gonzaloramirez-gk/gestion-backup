const MASTER_VOLUME = 0.28;
const ATTACK_SECONDS = 0.012;

type Tone = "sine" | "triangle";

export class SoundManager {
  private audio: { ctx: AudioContext; master: GainNode } | null = null;
  private muted = false;

  private getAudio(): { ctx: AudioContext; master: GainNode } {
    if (!this.audio) {
      const ctx = new AudioContext();
      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : MASTER_VOLUME;
      master.connect(ctx.destination);
      this.audio = { ctx, master };
    }

    const { ctx } = this.audio;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    return this.audio;
  }

  prime(): void {
    if (this.muted) return;
    try {
      this.getAudio();
    } catch {
      // El juego sigue si el navegador no puede habilitar Web Audio.
    }
  }

  private playTone(
    freq: number,
    endFreq: number,
    duration: number,
    level: number,
    delay = 0,
    type: Tone = "sine",
  ): void {
    if (this.muted) return;
    try {
      const { ctx, master } = this.getAudio();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = ctx.currentTime + delay;

      osc.type = type;
      osc.connect(gain);
      gain.connect(master);
      osc.frequency.setValueAtTime(freq, t);
      osc.frequency.linearRampToValueAtTime(endFreq, t + duration);
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(level, t + ATTACK_SECONDS);
      gain.gain.linearRampToValueAtTime(0, t + duration);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(t);
      osc.stop(t + duration);
    } catch {
      // No se bloquea el input si no hay audio disponible.
    }
  }

  jump(): void {
    this.playTone(300, 410, 0.18, 0.24);
  }

  land(): void {
    this.playTone(165, 132, 0.12, 0.17, 0, "triangle");
  }

  gameOver(): void {
    this.playTone(330, 312, 0.29, 0.24);
    this.playTone(247, 228, 0.38, 0.20, 0.19);
  }

  milestone(): void {
    [392, 494, 587].forEach((note, i) => {
      this.playTone(note, note, 0.22, 0.23, i * 0.12);
    });
  }

  bossArrive(): void {
    this.playTone(147, 138, 0.42, 0.27, 0, "triangle");
    this.playTone(220, 208, 0.36, 0.21, 0.21);
    this.playTone(294, 277, 0.34, 0.19, 0.41);
  }

  bossDefeat(): void {
    [392, 494, 587, 784].forEach((note, i) => {
      this.playTone(note, note, 0.28, 0.23, i * 0.13);
    });
  }

  setMuted(value: boolean): void {
    this.muted = value;
    if (!this.audio) return;
    const { ctx, master } = this.audio;
    master.gain.setTargetAtTime(value ? 0 : MASTER_VOLUME, ctx.currentTime, 0.015);
  }

  destroy(): void {
    if (!this.audio) return;
    const { ctx, master } = this.audio;
    this.audio = null;
    master.disconnect();
    void ctx.close().catch(() => undefined);
  }
}
