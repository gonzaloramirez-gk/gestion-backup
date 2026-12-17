import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeftIcon, GlobeIcon, MonitorIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card";
import { IpProvidersLine } from "@/components/feature/ip-providers";
import { IpRiskBadge } from "@/components/feature/ip-risk-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requirePm } from "@/lib/auth-guard";
import { getPersonById } from "@/lib/db/repos/people-switch";
import { listLogsByPerson } from "@/lib/db/repos/login-logs-switch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PAGE_SIZE = 25;

type PersonAccessPageProps = {
  params: Promise<{ personId: string }>;
  searchParams: Promise<{ page?: string | string[]; volver?: string | string[] }>;
};

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString("es-AR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  });
}

export async function generateMetadata({ params }: PersonAccessPageProps): Promise<Metadata> {
  const { personId } = await params;
  const person = await getPersonById(personId);
  return {
    title: person ? `${person.displayName} · Accesos PM` : "Accesos PM",
  };
}

export default async function PmPersonAccessPage({ params, searchParams }: PersonAccessPageProps) {
  await requirePm();
  const { personId } = await params;
  const query = await searchParams;
  const backQuery = typeof query.volver === "string" && query.volver ? query.volver : "";
  const backHref = backQuery ? `/pm/accesos?q=${encodeURIComponent(backQuery)}` : "/pm/accesos";
  const page = Math.max(1, Number(typeof query.page === "string" ? query.page : "1") || 1);

  const person = await getPersonById(personId);

  if (!person) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <PageHeader
          eyebrow="PM · Accesos"
          title="Persona no encontrada"
          description="No encontramos esa persona en el sistema."
        />
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MonitorIcon />
            </EmptyMedia>
            <EmptyTitle>Sin resultados</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <EmptyDescription>La persona que buscás no existe o fue eliminada.</EmptyDescription>
          </EmptyContent>
        </Empty>
        <div className="flex justify-center">
          <Link
            href={backHref}
            className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
          >
            <ArrowLeftIcon className="size-4" aria-hidden />
            Volver a accesos
          </Link>
        </div>
      </div>
    );
  }

  const offset = (page - 1) * PAGE_SIZE;
  const { logs, total } = await listLogsByPerson(personId, { offset, limit: PAGE_SIZE });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const baseHref = `/pm/accesos/${encodeURIComponent(personId)}`;
  const pageHref = (target: number) =>
    `${baseHref}?page=${target}${backQuery ? `&volver=${encodeURIComponent(backQuery)}` : ""}`;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        eyebrow="PM · Accesos"
        title={person.displayName}
        description={`Historial completo — ${total} entrada${total === 1 ? "" : "s"} registradas, de la más reciente a la más antigua. Usá “Última” para llegar al primer registro.`}
      />

      <div>
        <Link
          href={backHref}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" aria-hidden />
          Volver a accesos
        </Link>
      </div>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Historial de accesos</AppleCardTitle>
            <AppleCardDescription>
              Cada ingreso con su hora, ubicación e IP. {person.googleEmail ? `Email: ${person.googleEmail}. ` : ""}ID: {person.id}.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>

        {logs.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MonitorIcon />
              </EmptyMedia>
              <EmptyTitle>Sin accesos registrados</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>Todavía no hay entradas para esta persona.</EmptyDescription>
            </EmptyContent>
          </Empty>
        ) : (
          <>
            <ul className="divide-y divide-foreground/5">
              {logs.map((log) => (
                <li key={log.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <span className="inline-flex items-center gap-1.5 tabular-nums text-sm text-foreground">
                    <MonitorIcon className="size-3.5 text-muted-foreground" aria-hidden />
                    {formatWhen(log.loggedInAt)}
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                    <GlobeIcon className="size-3.5" aria-hidden />
                    {log.location ? `${log.location} · IP ${log.ip ?? "—"}` : log.ip ?? "sin IP"}
                  </span>
                  <IpRiskBadge risk={log.ipRisk} isProxy={log.ipIsProxy} />
                  <IpProvidersLine log={log} className="basis-full" />
                </li>
              ))}
            </ul>

            {totalPages > 1 ? (
              <div className="mt-2 space-y-3 border-t border-foreground/5 pt-3">
                <Pagination>
                  <PaginationContent>
                    {safePage > 1 ? (
                      <PaginationItem>
                        <PaginationPrevious href={pageHref(1)} text="Primera" />
                      </PaginationItem>
                    ) : null}
                    {safePage > 1 ? (
                      <PaginationItem>
                        <PaginationPrevious href={pageHref(safePage - 1)} text="Anterior" />
                      </PaginationItem>
                    ) : null}
                    <PaginationItem>
                      <span className="px-3 text-xs text-muted-foreground">
                        Página {safePage} de {totalPages}
                      </span>
                    </PaginationItem>
                    {safePage < totalPages ? (
                      <PaginationItem>
                        <PaginationNext href={pageHref(safePage + 1)} text="Siguiente" />
                      </PaginationItem>
                    ) : null}
                    {safePage < totalPages ? (
                      <PaginationItem>
                        <PaginationNext href={pageHref(totalPages)} text="Última" />
                      </PaginationItem>
                    ) : null}
                  </PaginationContent>
                </Pagination>
                <form action={baseHref} className="flex flex-wrap items-center gap-2">
                  {backQuery ? <input type="hidden" name="volver" value={backQuery} /> : null}
                  <label htmlFor="pm-access-page" className="text-xs text-muted-foreground">
                    Ir a la página
                  </label>
                  <Input
                    id="pm-access-page"
                    type="number"
                    name="page"
                    min={1}
                    max={totalPages}
                    defaultValue={safePage}
                    inputMode="numeric"
                    className="h-8 w-24"
                  />
                  <Button type="submit" size="sm" variant="outline">
                    Ir
                  </Button>
                </form>
              </div>
            ) : null}
          </>
        )}
      </AppleCard>
    </div>
  );
}
