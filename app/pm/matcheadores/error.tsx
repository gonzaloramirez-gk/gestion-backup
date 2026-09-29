"use client";

import { Button } from "@/components/ui/button";

/**
 * Límite de error del roster de matcheadores: reintento sin perder la ruta.
 */
export default function PmMatcheadoresError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 py-10 text-center">
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        No se pudo cargar el roster
      </h1>
      <p className="text-sm text-muted-foreground">
        La fuente del roster falló. Reintentá la carga.
      </p>
      <Button type="button" onClick={() => reset()}>
        Reintentar
      </Button>
    </div>
  );
}
