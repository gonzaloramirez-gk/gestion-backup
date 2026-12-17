import type { Metadata } from "next"
import Link from "next/link"
import { ArrowLeftIcon, GlobeIcon, MonitorIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { IpProvidersLine } from "@/components/feature/ip-providers"
import { IpRiskBadge } from "@/components/feature/ip-risk-badge"
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { requireAuth } from "@/lib/auth-guard"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { listLogsByPerson } from "@/lib/db/repos/login-logs-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const PAGE_SIZE = 10

type PersonLogsPageProps = {
  params: Promise<{ personId: string }>
  searchParams: Promise<{ page?: string | string[] }>
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString("es-AR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  })
}

export async function generateMetadata({ params }: PersonLogsPageProps): Promise<Metadata> {
  const { personId } = await params
  const person = await getPersonById(personId)
  return {
    title: person ? `${person.displayName} · Accesos` : "Accesos",
  }
}

export default async function PersonLogsPage({ params, searchParams }: PersonLogsPageProps) {
  await requireAuth()
  const { personId } = await params
  const { page: pageParam } = await searchParams
  const page = Math.max(1, Number(typeof pageParam === "string" ? pageParam : "1") || 1)

  const person = await getPersonById(personId)

  if (!person) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <PageHeader
          eyebrow="Asistencias"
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
            href="/asistencias"
            className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
          >
            <ArrowLeftIcon className="size-4" aria-hidden />
            Volver a asistencias
          </Link>
        </div>
      </div>
    )
  }

  const offset = (page - 1) * PAGE_SIZE
  const { logs, total } = await listLogsByPerson(personId, { offset, limit: PAGE_SIZE })
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const baseHref = `/asistencias/${personId}`

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        eyebrow="Asistencias · Logs de acceso"
        title={person.displayName}
        description={`Historial completo de accesos — ${total} entrada${total === 1 ? "" : "s"} registradas, de la más reciente a la más antigua.`}
      />

      <div>
        <Link
          href="/asistencias"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" aria-hidden />
          Volver a asistencias
        </Link>
      </div>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Historial de accesos</AppleCardTitle>
            <AppleCardDescription>
              Cada ingreso a “Mis tareas” con su hora y ubicación.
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
              <Pagination className="mt-2 border-t border-foreground/5 pt-3">
                <PaginationContent>
                  {page > 1 ? (
                    <PaginationItem>
                      <PaginationPrevious href={`${baseHref}?page=${page - 1}`} text="Anterior" />
                    </PaginationItem>
                  ) : null}
                  <PaginationItem>
                    <span className="px-3 text-xs text-muted-foreground">
                      Página {page} de {totalPages}
                    </span>
                  </PaginationItem>
                  {page < totalPages ? (
                    <PaginationItem>
                      <PaginationNext href={`${baseHref}?page=${page + 1}`} text="Siguiente" />
                    </PaginationItem>
                  ) : null}
                </PaginationContent>
              </Pagination>
            ) : null}
          </>
        )}
      </AppleCard>
    </div>
  )
}
