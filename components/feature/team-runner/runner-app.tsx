"use client";

/**
 * Team Runner — shell de Next para el motor puro (`./game`).
 *
 * Por ahora el estado diario (intentos y mejor puntaje) vive en localStorage
 * para poder iterar en local sin tocar la DB. Se migra a storage del servidor
 * en la siguiente iteración, con el mismo contrato `DayState`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card";
import { Button } from "@/components/ui/button";
import { Game, type GameState } from "./game/Game";
import { DEFAULT_CONFIG, type GameConfig } from "./game/config";

type DayState = { used: number; best: number };
type Props = { playerKey: string; playDate: string };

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

export function RunnerApp({ playerKey, playDate }: Props) {
  const [screen, setScreen] = useState<"lobby" | "game">("lobby");
  const [score, setScore] = useState(0);
  const [day, setDay] = useState<DayState | null>(null);
  const [gameState, setGameState] = useState<GameState>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [runId, setRunId] = useState(0);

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
    const canvas = canvasRef.current;
    if (!canvas || screen !== "game") return;
    const game = new Game(canvas, configRef, (value) => setScore(value), (state) => setGameState(state));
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameState]);

  const play = useCallback(() => {
    const current = day ?? readDayState(key);
    if (current.used >= MAX_ATTEMPTS) {
      setNotice("Usaste los dos intentos de hoy. Volvé mañana.");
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
  }, [day, key]);

  const backToLobby = useCallback(() => {
    gameRef.current?.destroy();
    gameRef.current = null;
    setScreen("lobby");
    setGameState("idle");
  }, []);

  const remaining = Math.max(0, MAX_ATTEMPTS - (day?.used ?? 0));

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4">
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Team Runner</AppleCardTitle>
            <AppleCardDescription>
              Esquivá rivales, activá poderes y sumá puntos. Dos intentos por día.
            </AppleCardDescription>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="rounded-full bg-foreground/5 px-2.5 py-1 tabular-nums">
              Mejor: {day?.best ?? 0}
            </span>
            <span className="rounded-full bg-foreground/5 px-2.5 py-1 tabular-nums">
              Intentos: {remaining}/{MAX_ATTEMPTS}
            </span>
          </div>
        </AppleCardHeader>

        {screen === "lobby" ? (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">
              Espacio o tocar para saltar. Flecha abajo para agacharte. Los poderes aparecen en el camino.
            </p>
            {notice ? <p className="text-sm text-destructive">{notice}</p> : null}
            <Button onClick={play} disabled={remaining === 0}>
              {remaining === 0 ? "Sin intentos hoy" : "Jugar"}
            </Button>
          </motion.div>
        ) : (
          <div className="space-y-3">
            <div className="relative">
              <canvas ref={canvasRef} className="w-full rounded-2xl" style={{ touchAction: "none" }} />
              <div className="pointer-events-none absolute top-3 right-3 rounded-full bg-background/70 px-3 py-1 text-sm font-semibold tabular-nums">
                {score}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>Espacio: saltar · Abajo: agacharse</span>
              {gameState === "gameover" ? (
                <div className="flex items-center gap-2">
                  <Button size="sm" onClick={play} disabled={remaining === 0}>
                    Reintentar
                  </Button>
                  <Button size="sm" variant="ghost" onClick={backToLobby}>
                    Volver
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </AppleCard>
    </div>
  );
}
