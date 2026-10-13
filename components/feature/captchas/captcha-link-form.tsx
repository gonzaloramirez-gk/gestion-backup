"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Vínculo manual de un email "Sin célula" a una persona del roster. */
export function CaptchaLinkForm({
  email,
  targets,
}: {
  email: string;
  targets: Array<{ personId: string; displayName: string; celula: string | null }>;
}) {
  const router = useRouter();
  const [personId, setPersonId] = useState("");
  const [query, setQuery] = useState("");
  const [pending, startTransition] = useTransition();

  function submit() {
    if (!personId) {
      toast.error("Elegí a quién vincular");
      return;
    }
    startTransition(async () => {
      const { linkCaptchaEmailAction } = await import("@/app/captchas/actions");
      const result = await linkCaptchaEmailAction(email, personId);
      if (result.ok) toast.success(`"${email}" vinculado`);
      else toast.error(result.error);
      router.refresh();
    });
  }

  if (targets.length === 0) return <p className="text-xs text-muted-foreground">Sin miembros para vincular.</p>;

  const q = query.trim().toLowerCase();
  const visible = q
    ? targets.filter(
        (target) =>
          target.displayName.toLowerCase().includes(q) || (target.celula ?? "").toLowerCase().includes(q),
      )
    : targets;
  const selected = targets.find((target) => target.personId === personId) ?? null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Buscar persona…"
        aria-label={`Buscar persona para ${email}`}
        className="h-8 min-w-40 flex-1"
      />
      <select
        aria-label={`Vincular ${email} a`}
        value={personId}
        disabled={pending}
        onChange={(event) => setPersonId(event.target.value)}
        className="h-8 min-w-40 flex-1 rounded-md border border-input bg-transparent px-2 text-sm"
      >
        <option value="">Elegir persona…</option>
        {visible.slice(0, 100).map((target) => (
          <option key={target.personId} value={target.personId}>
            {target.displayName}
            {target.celula ? ` · ${target.celula}` : ""}
          </option>
        ))}
      </select>
      {selected ? <span className="text-xs text-muted-foreground">{selected.displayName}</span> : null}
      <Button type="button" size="sm" disabled={pending || !personId} onClick={submit}>
        {pending ? "Vinculando…" : "Vincular"}
      </Button>
    </div>
  );
}
