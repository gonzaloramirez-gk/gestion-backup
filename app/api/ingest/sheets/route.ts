import {
  SheetsIngestError,
  assertIngestSecret,
  ingestSheetPush,
  validateIngestBody,
} from "@/lib/services/sheets-ingest"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST /api/ingest/sheets — push de filas trabajadas desde Apps Script.
 *
 * Contrato completo en docs/sheets-ingest.md. Auth por secreto compartido
 * (header `x-ingest-secret` vs `SHEETS_INGEST_SECRET`, comparación en tiempo
 * constante, el secreto jamás se loguea). Inserción idempotente + recálculo
 * solo de los miembro-día afectados (mismo pipeline que el sync CSV).
 */
export async function POST(request: Request): Promise<Response> {
  try {
    assertIngestSecret(request.headers.get("x-ingest-secret"))

    let json: unknown
    try {
      json = await request.json()
    } catch {
      return Response.json({ ok: false, error: "Cuerpo inválido: JSON malformado." }, { status: 400 })
    }

    const body = validateIngestBody(json)
    const result = await ingestSheetPush(body)
    return Response.json({
      ok: true,
      insertadas: result.insertadas,
      omitidas: result.omitidas,
      fechasRecalculadas: result.fechasRecalculadas,
    })
  } catch (error) {
    if (error instanceof SheetsIngestError) {
      return Response.json({ ok: false, error: error.message }, { status: statusOf(error.code) })
    }
    // Error inesperado (DB, etc.): mensaje genérico al caller, detalle solo
    // en el log del server — y nunca el secreto.
    console.error("[sheets-ingest] push fallido:", error instanceof Error ? error.message : String(error))
    return Response.json({ ok: false, error: "Error interno de ingesta." }, { status: 500 })
  }
}

function statusOf(code: SheetsIngestError["code"]): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401
    case "FORBIDDEN":
      return 403
    case "TOO_LARGE":
      return 413
    case "NOT_FOUND":
      return 404
    case "CONFIG":
    case "INTERNAL":
      return 500
    default:
      return 400
  }
}
