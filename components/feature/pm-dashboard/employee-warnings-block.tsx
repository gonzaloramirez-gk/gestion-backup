import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { EmployeeWarning } from "@/lib/db/repos/employee-late-warnings"
import { APP_TIMEZONE } from "@/lib/domain/date"

const statusLabels: Record<EmployeeWarning["status"], string> = {
  pending: "Pendiente", sending: "Enviando", sent: "Enviado", failed: "Fallido", uncertain: "Sin confirmación",
}
const formatter = new Intl.DateTimeFormat("es-AR", {
  timeZone: APP_TIMEZONE, dateStyle: "short", timeStyle: "short",
})

export function EmployeeWarningsBlock({ logs }: { logs: EmployeeWarning[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Avisos de puntualidad · Slack</CardTitle>
        <p className="text-xs text-muted-foreground">Tercer ingreso tardío semanal. Horario Argentina. Últimos 200 registros del filtro; sin sanciones automáticas.</p>
      </CardHeader>
      <CardContent>
        {logs.length === 0 ? <p className="py-4 text-sm text-muted-foreground">No hay avisos de puntualidad en este período.</p> : (
          <Table>
            <TableHeader><TableRow><TableHead>Usuario</TableHead><TableHead>Ingreso / intento</TableHead><TableHead>Mensaje</TableHead><TableHead>Entrega</TableHead></TableRow></TableHeader>
            <TableBody>{logs.map((log) => (
              <TableRow key={log.id}>
                <TableCell className="align-top"><p className="font-medium">{log.person_name}</p><p className="text-xs text-muted-foreground">{log.email ?? "Sin email"} · {log.celula ?? "Sin célula"}</p></TableCell>
                <TableCell className="align-top whitespace-nowrap"><p>{formatter.format(new Date(log.first_at))}</p><p className="text-xs text-muted-foreground">{log.attempted_at ? formatter.format(new Date(log.attempted_at)) : "Sin intento"}</p></TableCell>
                <TableCell className="min-w-64 max-w-xl whitespace-normal align-top text-sm">{log.message}</TableCell>
                <TableCell className="align-top"><p className={log.status === "failed" || log.status === "uncertain" ? "text-destructive" : ""}>{statusLabels[log.status]}</p>{log.error ? <p className="mt-1 max-w-56 whitespace-normal text-xs text-muted-foreground">{log.error}</p> : null}</TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}
