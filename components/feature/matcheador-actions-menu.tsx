"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2Icon, Settings2Icon, ShieldAlertIcon, UserMinusIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { todayISO } from "@/lib/domain/date";

type MatcheadorActionsMenuProps = {
  /** Stable person key (people.id) — also the DELETE route param. */
  personId: string;
  /** Visible name, used in dialog titles and aria labels. */
  label: string;
};

/**
 * Per-row gear menu for the PM roster: unlink the person from the project
 * or add a sanction (desde/hasta + motivo, same shape as the supervisor
 * TimeOffForm). Mutations go through the PM-only API routes — the server
 * pages stay read-only.
 */
export function MatcheadorActionsMenu({ personId, label }: MatcheadorActionsMenuProps) {
  const router = useRouter();
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [sanctionOpen, setSanctionOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [startDate, setStartDate] = useState(() => todayISO());
  const [endDate, setEndDate] = useState(() => todayISO());
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  function unlink() {
    setUnlinkOpen(false);
    startTransition(async () => {
      try {
        const res = await fetch(`/api/pm/matcheadores/${encodeURIComponent(personId)}`, {
          method: "DELETE",
        });
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          toast.error(body?.error ?? "No se pudo desvincular a la persona.");
          return;
        }
        toast.success(`${label} fue desvinculado del proyecto.`);
        router.refresh();
      } catch {
        toast.error("No se pudo desvincular a la persona.");
      }
    });
  }

  function sanction(event: React.FormEvent) {
    event.preventDefault();
    if (!startDate || !endDate) {
      setFormError("Indicá desde y hasta.");
      return;
    }
    if (endDate < startDate) {
      setFormError("Hasta no puede ser anterior a Desde.");
      return;
    }
    if (!note.trim()) {
      setFormError("El motivo es obligatorio.");
      return;
    }
    setFormError(null);
    startTransition(async () => {
      try {
        const res = await fetch("/api/pm/sanciones", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ personId, startDate, endDate, note: note.trim() }),
        });
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          setFormError(body?.error ?? "No se pudo registrar la sanción.");
          return;
        }
        setSanctionOpen(false);
        setNote("");
        toast.success(`Sanción registrada para ${label}.`);
        router.refresh();
      } catch {
        setFormError("No se pudo registrar la sanción.");
      }
    });
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              aria-label={`Acciones de ${label}`}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
            >
              <Settings2Icon className="size-4" aria-hidden />
            </Button>
          }
        />
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onClick={() => setUnlinkOpen(true)}>
            <UserMinusIcon aria-hidden />
            Desvincular del proyecto
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setSanctionOpen(true)}>
            <ShieldAlertIcon aria-hidden />
            Sumar sanción
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={unlinkOpen} onOpenChange={setUnlinkOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Desvincular a {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Se eliminan sus vínculos con el proyecto, pero su persona e historial se conservan.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={unlink} disabled={isPending}>
              {isPending ? (
                <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
              ) : null}
              Desvincular
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={sanctionOpen} onOpenChange={setSanctionOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sancionar a {label}</DialogTitle>
            <DialogDescription>
              La sanción queda aprobada y visible en la pestaña de sanciones.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={sanction} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`sancion-desde-${personId}`}>Desde</Label>
                <Input
                  id={`sancion-desde-${personId}`}
                  type="date"
                  required
                  value={startDate}
                  onChange={(event) => setStartDate(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`sancion-hasta-${personId}`}>Hasta</Label>
                <Input
                  id={`sancion-hasta-${personId}`}
                  type="date"
                  required
                  value={endDate}
                  onChange={(event) => setEndDate(event.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`sancion-motivo-${personId}`}>Motivo</Label>
              <Input
                id={`sancion-motivo-${personId}`}
                placeholder="Motivo de la sanción…"
                required
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
            {formError ? (
              <p role="alert" className="text-sm text-destructive">
                {formError}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setSanctionOpen(false)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={isPending}>
                {isPending ? (
                  <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                ) : null}
                Guardar sanción
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
