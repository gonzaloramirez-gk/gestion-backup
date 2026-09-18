import { PageHeader } from "@/components/layout/page-header";
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card";
import { PmAccessPicker } from "@/components/feature/pm-access-picker";
import { requirePm } from "@/lib/auth-guard";
import { listPeople } from "@/lib/db/repos/people-switch";

export const metadata = {
  title: "Accesos",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ q?: string | string[] }>;
};

/**
 * Hub de historial de accesos para PM: elige una persona y abre su historial
 * completo (primer registro al último). La ruta detalle vive en
 * `/pm/accesos/[personId]`; `?q=` solo precarga el buscador (deep-link).
 */
export default async function PmAccessIndexPage({ searchParams }: Props) {
  await requirePm();
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim() : "";
  const people = await listPeople();
  const options = people.map((person) => ({
    id: person.id,
    displayName: person.displayName,
    email: person.googleEmail,
  }));

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        title="Accesos"
        description="Elegí una persona para ver su historial completo de accesos, del primer registro al último."
      />

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Buscar persona</AppleCardTitle>
            <AppleCardDescription>El filtro se aplica mientras escribís.</AppleCardDescription>
          </div>
        </AppleCardHeader>
        <PmAccessPicker people={options} initialQuery={q} />
      </AppleCard>
    </div>
  );
}
