"use client";

/**
 * Team Runner — shell de Next para el motor puro (`./game`).
 *
 * Layout inmersivo: canvas grande + ranking global al costado. El estado de
 * intentos/mejor puntaje vive en localStorage y el ranking en un JSON local del
 * server; se migran a DB en la siguiente iteración.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import { ArrowLeftIcon, TrophyIcon, Volume2Icon, VolumeXIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { submitRunnerScoreAction } from "@/lib/actions/team-runner";
import { RUNNER_RANKING_LIMIT } from "@/lib/team-runner/limits";
import type { RunnerRanking } from "@/lib/team-runner/ranking";
import { Game, type GameState } from "./game/Game";
import { DEFAULT_CONFIG, type GameConfig } from "./game/config";
import { RunnerTutorial } from "./runner-tutorial";
import { cn } from "@/lib/utils";

type DayState = { used: number; best: number };
type Props = {
  playerKey: string;
  playerName: string;
  playDate: string;
  resetAt?: string;
  backHref: string;
  initialRanking: RunnerRanking;
  offsetMain?: boolean;
  seed?: string;
};

const MAX_ATTEMPTS = 2;

function storageKey(playerKey: string, playDate: string): string {
  return `team-runner:${playerKey}:${playDate}`;
}

function readDayState(key: string): DayState {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { used: 0, best: 0 };
    const parsed = JSON.parse(raw) as Partial<DayState>;
    return {
      used: Number.isFinite(parsed.used) ? Math.max(0, Number(parsed.used)) : 0,
      best: Number.isFinite(parsed.best) ? Math.max(0, Number(parsed.best)) : 0,
    };
  } catch {
    return { used: 0, best: 0 };
  }
}

function writeDayState(key: string, state: DayState): void {
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // Modo privado / storage lleno: el juego sigue andando en memoria.
  }
}

export function RunnerApp({ playerKey, playerName, playDate, backHref, initialRanking, offsetMain = true, seed, resetAt }: Props) {
  const prefersReducedMotion = useReducedMotion();
  const [screen, setScreen] = useState<"lobby" | "game">("lobby");
  const [score, setScore] = useState(0);
  const [day, setDay] = useState<DayState | null>(null);
  const [gameState, setGameState] = useState<GameState>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [runId, setRunId] = useState(0);
  const [ranking, setRanking] = useState<RunnerRanking>(initialRanking);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [muted, setMuted] = useState(() => {
    try {
      return localStorage.getItem("team-runner:muted") === "1";
    } catch {
      return false;
    }
  });
  const [bossLevel, setBossLevel] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [resetCountdown, setResetCountdown] = useState<string>("");

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gameRef = useRef<Game | null>(null);
  const configRef = useRef<GameConfig>(DEFAULT_CONFIG);
  const key = storageKey(playerKey, playDate);

  useEffect(() => {
    const initial = readDayState(key);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDay(initial);
  }, [key]);

  useEffect(() => {
    try {
      if (localStorage.getItem("team-runner:tutorial") !== "1") {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setTutorialOpen(true);
      }
    } catch {
      // Sin storage: no abrimos automáticamente.
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("team-runner:muted", muted ? "1" : "0");
    } catch {
      // Sin storage: el mute no persiste, pero el juego sigue.
    }
  }, [muted]);

  useEffect(() => {
    gameRef.current?.setMuted(muted);
  }, [muted]);

  const closeTutorial = useCallback((open: boolean) => {
    setTutorialOpen(open);
    if (!open) {
      try {
        localStorage.setItem("team-runner:tutorial", "1");
      } catch {
        // Sin storage: se vuelve a mostrar la próxima.
      }
    }
  }, []);

  const remaining = Math.max(0, MAX_ATTEMPTS - (day?.used ?? 0));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || screen !== "game") return;
    const game = new Game(canvas, configRef, (value) => setScore(value), (state) => setGameState(state), {
      seed: seed ?? playDate,
      reducedMotion: prefersReducedMotion ?? false,
      muted,
      onBossLevel: (level) => {
        setBossLevel(level?.label ?? null);
        if (level) {
          window.setTimeout(() => setBossLevel(null), 2000);
        }
      },
    });
    game.setHighScore(day?.best ?? 0);
    gameRef.current = game;
    game.start();
    return () => {
      game.destroy();
      gameRef.current = null;
    };
    // day se usa solo al crear el juego; cambiarlo luego no debe recrearlo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, key, runId]);

  useEffect(() => {
    if (gameState !== "gameover" || !day) return;
    const best = Math.max(day.best, score);
    const next = { used: Math.max(day.used, 1), best };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDay(next);
    writeDayState(key, next);
    gameRef.current?.setHighScore(best);
    if (score > 0) {
      void submitRunnerScoreAction({
        playerKey,
        player: playerName,
        score,
        date: playDate,
        runKey: `${playerKey}:${playDate}:${runId}`,
      })
        .then((updated) => setRanking(updated))
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameState]);

  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      gameRef.current?.begin();
      return;
    }
    const id = window.setTimeout(() => setCountdown((value) => (value === null ? null : value - 1)), 1000);
    return () => window.clearTimeout(id);
  }, [countdown]);

  useEffect(() => {
    if (countdown === null) return;
    const handler = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        setCountdown(0);
        gameRef.current?.begin();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [countdown]);

  // Countdown to the next 9am reset when attempts are exhausted.
  useEffect(() => {
    if (!resetAt) return;
    const target = new Date(resetAt).getTime();
    const tick = () => {
      const diff = Math.max(0, target - Date.now());
      const h = Math.floor(diff / 3_600_000);
      const m = Math.floor((diff % 3_600_000) / 60_000);
      const s = Math.floor((diff % 60_000) / 1000);
      setResetCountdown(
        `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`,
      );
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [resetAt]);

  const play = useCallback(() => {
    const current = day ?? readDayState(key);
    if (current.used >= MAX_ATTEMPTS) {
      setNotice("Usaste los dos intentos. Se renuevan a las 09:00.");
      return;
    }
    const next = { used: current.used + 1, best: current.best };
    setDay(next);
    writeDayState(key, next);
    setNotice(null);
    setScore(0);
    setGameState("idle");
    setRunId((id) => id + 1);
    setScreen("game");
    setCountdown(3);
  }, [day, key]);

  const backToLobby = useCallback(() => {
    gameRef.current?.destroy();
    gameRef.current = null;
    setScreen("lobby");
    setGameState("idle");
    setCountdown(null);
  }, []);

  return (
    <div
      className={cn(
        "team-runner-app relative left-1/2 w-screen -translate-x-1/2 bg-[radial-gradient(circle_at_50%_0%,oklch(0.8882_0.1981_125.5383_/_0.16),transparent_55%)] text-foreground",
        offsetMain && "-my-8",
      )}
    >
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-[1500px] flex-col justify-center px-4 py-4 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3 pb-3">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href={backHref}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white/5 px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground focus-visible:bg-white/10 focus-visible:outline-none"
            >
              <ArrowLeftIcon className="size-3.5" aria-hidden />
              Volver
            </Link>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold tracking-tight">Team Runner</h1>
              <p className="truncate text-xs text-muted-foreground">{playerName}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs">
            {bossLevel ? (
              <span className="rounded-full bg-amber-500/15 px-3 py-1.5 font-semibold text-amber-300 ring-1 ring-amber-400/30">
                {bossLevel}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => setMuted((value) => !value)}
              className="inline-flex size-8 items-center justify-center rounded-full bg-white/5 text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground focus-visible:bg-white/10 focus-visible:outline-none"
              aria-label={muted ? "Activar sonido" : "Silenciar sonido"}
              title={muted ? "Sonido apagado" : "Sonido encendido"}
            >
              {muted ? <VolumeXIcon className="size-3.5" aria-hidden /> : <Volume2Icon className="size-3.5" aria-hidden />}
            </button>
            <span className="rounded-full bg-white/5 px-3 py-1.5 tabular-nums text-muted-foreground">
              Mejor <strong className="text-foreground">{day?.best ?? 0}</strong>
            </span>
            <span className="rounded-full bg-white/5 px-3 py-1.5 tabular-nums text-muted-foreground">
              Intentos <strong className="text-foreground">{remaining}/{MAX_ATTEMPTS}</strong>
            </span>
          </div>
        </header>

        <div className="grid min-h-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_330px]">
          <main className="relative flex min-h-0 flex-col justify-center">
            {screen === "lobby" ? (
              <motion.div
                initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex flex-col items-center justify-center gap-5 py-8 text-center"
              >
                <Image
                  src="/team-runner/player/run-03.png"
                  alt=""
                  width={284}
                  height={423}
                  priority
                  className="h-40 w-auto drop-shadow-[0_0_36px_oklch(0.8882_0.1981_125.5383_/_0.35)] sm:h-56"
                />
                <div className="max-w-xl space-y-1.5">
                  <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">¿Cuánto aguantás?</h2>
                  <p className="text-sm text-muted-foreground">
                    Esquivá rivales, activá poderes y sumá puntos. Dos intentos por día; el ranking se actualiza al terminar.
                  </p>
                </div>
                {notice ? <p className="text-sm text-destructive">{notice}</p> : null}
                {remaining === 0 ? (
                  <div className="flex flex-col items-center gap-3 rounded-2xl border border-amber-400/30 bg-amber-500/10 px-6 py-5 text-center">
                    <p className="text-sm font-semibold text-amber-300">Usaste los 2 intentos de hoy</p>
                    <p className="text-xs text-muted-foreground">Próximo intento disponible en</p>
                    <span className="font-mono text-3xl font-bold tabular-nums text-foreground">{resetCountdown}</span>
                    <p className="text-[11px] text-muted-foreground">Los intentos se renuevan a las 09:00</p>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      size="lg"
                      onClick={play}
                      disabled={remaining === 0}
                      className="focus-visible:bg-primary/80 focus-visible:outline-none focus-visible:ring-0"
                    >
                      {remaining === 0 ? "Sin intentos" : "Jugar"}
                    </Button>
                    <Button
                      size="lg"
                      variant="outline"
                      onClick={() => setTutorialOpen(true)}
                      className="focus-visible:bg-white/10 focus-visible:outline-none focus-visible:ring-0"
                    >
                      Cómo jugar
                    </Button>
                  </div>
                )}
                {remaining > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setTutorialOpen(true)}
                    className="focus-visible:bg-white/10 focus-visible:outline-none focus-visible:ring-0"
                  >
                    Cómo jugar
                  </Button>
                ) : null}
              </motion.div>
            ) : (
              <div className="w-full space-y-3">
                <div className="relative">
                  <canvas
                    ref={canvasRef}
                    className="w-full rounded-2xl border border-white/10 bg-black/20 shadow-2xl shadow-black/40"
                    style={{ touchAction: "none" }}
                  />
                  {countdown !== null && countdown > 0 ? (
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                      <span className="text-7xl font-bold tabular-nums text-white drop-shadow-[0_0_24px_oklch(0.8882_0.1981_125.5383_/_0.6)]">
                        {countdown}
                      </span>
                    </div>
                  ) : null}
                  <div className="pointer-events-none absolute top-3 right-3 rounded-full bg-background/70 px-3 py-1 text-sm font-semibold tabular-nums">
                    {score}
                  </div>
                  {gameState === "gameover" ? (
                    <div className="absolute inset-x-0 bottom-3 flex justify-center px-3">
                      <div className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-white/10 bg-background/85 p-4 backdrop-blur">
                        <div className="flex items-center justify-between">
                          <span className="text-xs uppercase tracking-wide text-muted-foreground">Partida terminada</span>
                          <span className="text-xs tabular-nums text-muted-foreground">Mejor {day?.best ?? 0}</span>
                        </div>
                        <div className="flex items-baseline justify-between">
                          <span className="text-3xl font-bold tabular-nums">{score}</span>
                          <span className="text-xs text-muted-foreground">puntos</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {remaining > 0 ? (
                            <Button
                              size="sm"
                              onClick={play}
                              className="focus-visible:bg-primary/80 focus-visible:outline-none focus-visible:ring-0"
                            >
                              Reintentar ({remaining} {remaining === 1 ? "intento" : "intentos"})
                            </Button>
                          ) : (
                            <span className="rounded-lg bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 ring-1 ring-amber-400/30">
                              Sin intentos · {resetCountdown}
                            </span>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={backToLobby}
                            className="focus-visible:bg-white/10 focus-visible:outline-none focus-visible:ring-0"
                          >
                            Volver al lobby
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </main>

          <aside className="min-h-0 xl:pt-1">
            <RankingPanel ranking={ranking} playerName={playerName} />
          </aside>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 pt-3 text-xs text-muted-foreground">
          <span>Espacio / tocar: saltar · ↓ / S: agacharse</span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setTutorialOpen(true)}
              className="rounded-full px-2 py-1 font-medium transition-colors hover:bg-white/5 hover:text-foreground focus-visible:bg-white/10 focus-visible:outline-none"
            >
              Cómo jugar
            </button>
            <span>Ranking global · top {RUNNER_RANKING_LIMIT}</span>
          </div>
        </footer>
      </div>

      <RunnerTutorial open={tutorialOpen} onOpenChange={closeTutorial} />
    </div>
  );
}

const RankingPanel = memo(function RankingPanel({ ranking, playerName }: { ranking: RunnerRanking; playerName: string }) {
  const normalized = playerName.trim().toLowerCase();
  const inTop = ranking.top.some((entry) => entry.player.trim().toLowerCase() === normalized);

  return (
    <section className="flex h-full flex-col rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold">
          <TrophyIcon className="size-4 text-amber-400" aria-hidden />
          Ranking de partidas
        </h2>
        <span className="text-[11px] tabular-nums text-muted-foreground">{ranking.total} partidas</span>
      </div>

      {ranking.top.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Todavía no hay partidas. Jugá y entrá al top.
        </p>
      ) : (
        <ol className="mt-3 space-y-1">
          {ranking.top.map((entry) => {
            const isMe = entry.player.trim().toLowerCase() === normalized;
            return (
              <li
                key={`${entry.rank}-${entry.player}-${entry.date}`}
                className={cn(
                  "flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm",
                  isMe ? "bg-primary/15 text-foreground ring-1 ring-primary/30" : "text-muted-foreground",
                )}
              >
                <span className="w-5 shrink-0 text-right text-xs font-semibold tabular-nums">{entry.rank}</span>
                <span className="min-w-0 flex-1 truncate font-medium">
                  {entry.player}
                  <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">{entry.date}</span>
                </span>
                <span className="shrink-0 text-xs font-semibold tabular-nums text-foreground">{entry.score}</span>
              </li>
            );
          })}
        </ol>
      )}

      {ranking.me && !inTop ? (
        <div className="mt-3 border-t border-white/10 pt-3">
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Tu mejor partida</p>
          <div className="mt-1 flex items-center gap-2 rounded-lg bg-primary/15 px-2 py-1.5 text-sm ring-1 ring-primary/30">
            <span className="w-5 shrink-0 text-right text-xs font-semibold tabular-nums">{ranking.me.rank}</span>
            <span className="min-w-0 flex-1 truncate font-medium">
              {ranking.me.player}
              <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">{ranking.me.date}</span>
            </span>
            <span className="shrink-0 text-xs font-semibold tabular-nums">{ranking.me.score}</span>
          </div>
        </div>
      ) : null}

      {!ranking.me ? (
        <p className="mt-3 border-t border-white/10 pt-3 text-[11px] text-muted-foreground">
          Tu mejor partida aparece acá al terminar una.
        </p>
      ) : null}
    </section>
  );
});
