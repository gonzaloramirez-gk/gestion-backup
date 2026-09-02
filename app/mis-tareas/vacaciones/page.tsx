import type { Metadata } from "next";
import { CalendarClockIcon, LuggageIcon } from "lucide-react";

import { AppleCard } from "@/components/feature/card";
import { VacationHowTo } from "@/components/feature/vacation-how-to";
import { VacationPlanner } from "@/components/feature/vacation-planner";
import { VacationRequestList } from "@/components/feature/vacation-request-list";
import { VacationRulesCard } from "@/components/feature/vacation-rules-card";
import { requirePerson } from "@/lib/auth-guard";
import { getAllHolidaysCached } from "@/lib/services/holidays";
import {
  getVacationConfig,
  listVacationsByCelula,
  listVacationsByMember,
  listMembersForPerson,
  memberVacationsEnabled,
} from "@/lib/services/vacations";
import { todayISO } from "@/lib/domain/date";
import { vacationRequestsOpen } from "@/lib/domain/vacations";

export const metadata: Metadata = {
  title: "Vacaciones",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * /mis-tareas/vacaciones — self-service de vacaciones v3 (VR-8, VR-10).
 * Por miembro linkeado: header → reglas → vacation-planner (calendario +
 * resumen = la ÚNICA superficie de pedido) → lista de pedidos. La persona ve
 * SOLO su(s) célula(s).
 *
 * Wiring v3:
 * - `usedBlocks` se computa ACÁ server-side (misma lógica que el helper
 *   activo `activeBlockCount` del service): suma blocks.length de los pedidos
 *   propios no cancelados → límite ACUMULADO para el preview y el planner.
 * - `cellRanges` EXCLUYE los pedidos del propio member (request.memberId ===
 *   member.id) para que el preview nunca marque a la persona contra sí misma
 *   (fix doble submit).
 * - `today` (todayISO ART) se pasa al planner → resumen para un preview
 *   determinista, igual que en la validación server-side.
 */
export default async function VacacionesPage() {
  const personId = await requirePerson();
  const members = await listMembersForPerson(personId);
  const holidayDates = (await getAllHolidaysCached()).map(
    (holiday) => holiday.date,
  );
  const today = todayISO();
  // Plazo del autoservicio (31/10/2026 inclusive, ART) — tercera vía además
  // del gate de producción: aunque VACACIONES_HABILITADAS esté on, pasado el
  // deadline el miembro ya no puede pedir.
  const deadlinePassed = !vacationRequestsOpen(today);

  // Cartel fijo del boletín oficial: las fechas del año están sujetas a
  // cambios hasta que se publique. Visible en TODOS los estados. Amber suave
  // a propósito: llama la atención sin gritar (aviso informativo, no error).
  const bulletinBanner = (
    <div className="flex items-start gap-3 rounded-xl bg-amber-500/10 p-4 ring-1 ring-amber-500/25">
      <CalendarClockIcon className="mt-0.5 size-4 shrink-0 text-amber-600/80 dark:text-amber-400/80" aria-hidden />
      <div>
        <p className="text-sm font-medium text-foreground">Las vacaciones pueden cambiar</p>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Todavía no está publicado el boletín oficial de vacaciones, así que las fechas
          están sujetas a cambios.
        </p>
      </div>
    </div>
  );

  if (members.length === 0) {
    return (
      <div className="space-y-6">
        <header>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            Vacaciones
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Todavía no estás vinculado a ninguna célula. Avisale a tu supervisor
            para que te vincule.
          </p>
        </header>
        {bulletinBanner}
        <AppleCard className="gap-0">
          <div>
            <h4 className="text-sm font-semibold tracking-tight text-foreground">
              Cómo pedir vacaciones
            </h4>
            <div className="mt-3">
              <VacationHowTo />
            </div>
          </div>
          <div className="my-4 h-px bg-foreground/5" aria-hidden />
          <div>
            <h4 className="text-sm font-semibold tracking-tight text-foreground">
              Reglas de vacaciones
            </h4>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Todo lo que tenés que saber antes de pedir tus vacaciones.
            </p>
            <div className="mt-3">
              <VacationRulesCard />
            </div>
          </div>
        </AppleCard>
      </div>
    );
  }

  // Precomputar los datos de cada miembro (los servicios están memoizados).
  const sections = await Promise.all(
    members.map(async (member) => {
      const cellKey = member.celula ?? member.userId;
      const [cellRequests, ownRequests, config] = await Promise.all([
        listVacationsByCelula(cellKey),
        listVacationsByMember(member.id),
        getVacationConfig(member.id),
      ]);
      // Límite ACUMULADO (espejo de activeBlockCount del service): semanas de
      // los pedidos propios activos (no cancelados).
      const usedBlocks = ownRequests
        .filter((request) => !request.cancelledAt)
        .reduce((total, request) => total + request.blocks.length, 0);
      // Pre-check de solapamiento EXCLUYENDO al propio member (doble submit). Cada
      // bloque bloquea hasta su exclEnd (corrimiento por feriado libre).
      const cellRanges = cellRequests
        .filter(
          (request) => !request.cancelledAt && request.memberId !== member.id,
        )
        .flatMap((request) =>
          request.blocks.map((block) => ({
            start: block.startDate,
            end: block.exclEnd ?? block.endDate,
          })),
        );
      return {
        member,
        cellKey,
        cellRequests,
        ownRequests,
        config,
        cellRanges,
        usedBlocks,
      };
    }),
  );

  return (
    <div className="space-y-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            Solicitud de vacaciones
          </h2>
        </div>
      </header>

      {bulletinBanner}

      {sections.map(
        ({
          member,
          cellRequests,
          ownRequests,
          config,
          cellRanges,
          usedBlocks,
        }) => (
          <section key={member.id} className="space-y-4">
            <header className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold tracking-tight text-foreground">
                {member.displayName ?? member.name}
              </h3>
              <span className="rounded-full bg-foreground/5 px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                {member.celula ?? "sin nombre"}
              </span>
            </header>

            <AppleCard className="gap-0">
              <div>
                <h4 className="text-sm font-semibold tracking-tight text-foreground">
                  Cómo pedir vacaciones
                </h4>
                <div className="mt-3">
                  <VacationHowTo />
                </div>
              </div>

              <div className="my-4 h-px bg-foreground/5" aria-hidden />

              <div>
                {memberVacationsEnabled() && !deadlinePassed ? (
                  <VacationPlanner
                    memberId={member.id}
                    memberName={member.displayName ?? member.name}
                    cellName={member.celula ?? "sin nombre"}
                    cellRequests={cellRequests}
                    config={config}
                    holidays={holidayDates}
                    cellRanges={cellRanges}
                    usedBlocks={usedBlocks}
                    today={today}
                  />
                ) : deadlinePassed ? (
                  <div className="space-y-3 rounded-xl bg-muted/40 p-4 ring-1 ring-foreground/5">
                    <p className="text-sm font-medium text-foreground">
                      El plazo para pedir vacaciones venció el 31 de octubre de 2026
                    </p>
                    <p className="text-sm text-muted-foreground">
                      Si necesitás vacaciones, avisale a tu supervisor.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3 rounded-xl bg-muted/40 p-4 ring-1 ring-foreground/5">
                    <p className="text-sm font-medium text-foreground">
                      Pronto vas a poder pedir vacaciones
                    </p>
                    <p className="text-sm text-muted-foreground">
                      El calendario de autoservicio se habilita pronto. Si necesitás vacaciones
                      antes, avisale a tu supervisor.
                    </p>
                  </div>
                )}
              </div>

              <div className="my-4 h-px bg-foreground/5" aria-hidden />

              <div>
                <h4 className="text-sm font-semibold tracking-tight text-foreground">
                  Reglas de vacaciones
                </h4>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Todo lo que tenés que saber antes de pedir tus vacaciones.
                </p>
                <div className="mt-3">
                  <VacationRulesCard />
                </div>
              </div>

              <div className="my-4 h-px bg-foreground/5" aria-hidden />

              <div>
                <h4 className="text-sm font-semibold tracking-tight text-foreground">
                  Historial
                </h4>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Todas tus solicitudes: aprobadas, en revisión y canceladas.
                  ¿Cambios de fechas o cancelación? Avisale a tu supervisor.
                </p>
                <div className="mt-3">
                  <VacationRequestList requests={ownRequests} />
                </div>
              </div>
            </AppleCard>
          </section>
        ),
      )}
    </div>
  );
}
