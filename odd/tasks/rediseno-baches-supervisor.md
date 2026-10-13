# Rediseño de /members/baches (jerarquía UX/UI)

Objetivo: rehacer la jerarquía visual de la vista de baches del supervisor (`BachesView`, compartida con `/pm/seguimiento/baches`) — los totales en prosa y el árbol plano tarea→día→bache hacían la info difícil de leer.
Branch: `feat/analiticas-iniciativas` (misma rama de trabajo de la sesión). Delivery: ask-on-risk. Test runner: `node --import tsx --test --test-force-exit`.

## Specs

- **S1 — Diagnóstico del usuario (textual):** "podemos rediseñar /members/baches?periodo=personalizado&desde=2026-10-09&hasta=2026-10-09 porque siento que no es claro la info y no se no me gusta, aporta valor siendo un ux ui senior y mejorando las jerarquias y como se muestra la info".
- **S2 — Jerarquía MACRO:** los totales dejan de ser una línea de prosa y pasan a una grilla de 4 tiles (Inactivo pendiente / Exceso / Justificados / Personas) con valor grande, label arriba y hint de composición (`StatTile`, local al archivo).
- **S3 — Persona escaneable:** la meta-línea corrida de 6 datos se convierte en chips consistentes (`CHIP` const única): pendientes y tareas (neutros), justificados/parciales (azul), cambios de iniciativa (muted), exceso (ámbar).
- **S4 — Puesto visible:** el número de ranking pasa de texto plano a chip (`bg-foreground/10`, tabular-nums) para anclar el orden.
- **S5 — Profundidad del árbol:** cada bloque de DÍA dentro de una tarea lleva `border-l-2 + pl-3` (se lee como hijo de la tarea) y la barra de la persona sube a `h-1.5`.
- **S6 — Rótulo de sección:** cuando la vista no muestra secciones por célula (supervisor), aparece el label "Detalle por persona" (uppercase tracking-wide muted) entre los tiles y las cards.
- **S7 — No romper:** misma vista para la PM (células/PM = solo lectura), flujos de justificación y diálogos intactos; los tests que auditan el SOURCE (`baches-view-format-parity`, `baches-person-dialog-audit`, `member-day-justify-direct`) siguen verdes.
- **S8 — Justificar desde la vista para AMBAS fuentes (pedido del usuario):** el botón **Justificar/Ver** por ventana ahora también aplica a baches de **planilla** (antes solo Supabase) — abre el MISMO `BachePersonDialog` con el ancla de planilla (`memberId` del task entry; fallback `member:<id>`); el pill de "Justificado" del día también abre el diálogo para planilla. El service agrega `memberId?` a `BacheTaskEntry` (primer member que aportó la entrada; `mergeBacheGroups` lo propaga por spread). La vista PM sigue siendo solo lectura.
- **S9 — Justificación ligada al DÍA (pedido del usuario; refinado 2026-10-13):** **UN solo botón "Justificar" por día** en el header del día (junto al neto), visible solo con ventanas pendientes — abre el **modal ENTERO del día** (todo lo de esa iniciativa para esa persona) y desde ahí se elige la ventana. Se quitó el botón Justificar/Ver por ventana (se repetía por fila, "2 veces Justificar"). "Ver" de días sin pendientes queda en el pill "Justificado X" (tooltip de motivos + abre el detalle del día).

## Tasks

- T1 [S2] Tiles macro (StatTile + grilla) reemplazan la prosa de totales — ✅
- T2 [S3,S4] Chips de persona + chip de puesto + barra h-1.5 — ✅
- T3 [S5,S6] Profundidad del árbol (border-l en días) + label "Detalle por persona" — ✅
- T4 [S7] Verificación: tsc + eslint limpios; 43/43 en los suites de baches/source-audit — ✅
- T5 [S8] Justificar desde la vista (planilla incluida): botón Justificar/Ver por ventana + pill del día abren el BachePersonDialog con ancla memberId; `memberId?` en BacheTaskEntry — ✅
- T6 [S9] Justificación ligada al día: `initialFormKey` de la ventana ORIGINAL → modal del día + auto-form en un paso (Justificar); Ver abre el detalle del día — ✅ (refinado en T7)
- T7 [S9] UN Justificar por DÍA: botón único en el header del día (junto al neto, solo con pendientes); se quitó el botón por ventana y el plumbing initialFormKey de la vista — ✅
- T8 [S9] Línea del día llamativa: banda tintada + fecha pill invertida + chip de pendientes fuerte + neto text-base + Justificar con presencia — ✅

## Log

- L1 (2026-10-13, textual): "che podemos rediseñar /members/baches?periodo=personalizado&desde=2026-10-09&hasta=2026-10-09 porque siento que no es claro la info y no se no me gusta, aporta valor siendo un ux ui senior y mejorando las jerarquias y como se muestra la info"
- L2 (2026-10-13, ejecución): pase de jerarquía (T1–T4) sobre `baches-view.tsx` — sin cambios de lógica/datos; copy de totales reemplazado por tiles (los textos viejos no estaban atados a tests). Evidencia: 43/43 + tsc/eslint limpios. La barra sigue siendo proporcional al máximo del alcance (peor = 100 %). Próximos pasos posibles si el usuario quiere más: personas colapsables (peor abierta por defecto), toolbar unificada, comparativa por persona con la barra + delta vs promedio del alcance.
- L3 (2026-10-13, textual del usuario): "y que tambien se pueda justificar desde esa vista si se desea"
- L4 (2026-10-13, ejecución): T5 — justificación desde la vista para PLANILLA (además de Supabase): el gate `canOpenSupaJustify && taskId.startsWith("supabase:")` se reemplazó por `canJustify` con ancla según fuente (platform → personId; planilla → `memberId` del entry, fallback `member:<id>`); el pill del día y el botón por ventana usan el mismo target; el diálogo (`BachePersonDialog`) sigue resolviendo ventanas/permisos server-side (getBacheWindowsAction cubre ambas fuentes). Service: `memberId?` en BacheTaskEntry + TaskAcc + `taskEntryOf` (primer member) + passthrough del mapper; merge lo propaga por spread. Evidencia: 98/98 en baches (overview + audits de source + paridad cross-surface) + tsc/eslint limpios.
- L5 (2026-10-13, textual del usuario): "que la justificacion este ligada al dia, asi nos abre el modal entero con todo lo de ese dia sobre esa inciativa, asi es mas comodo"
- L6 (2026-10-13, ejecución): T6 — wiring member-day aplicado en BachesView: Justificar por ventana calcula `bacheWindowFormKey(fecha, HH:MM de la ventana ORIGINAL)` y lo manda como `initialFormKey` → el diálogo abre el modal ENTERO del día (todas las ventanas de esa persona en esa iniciativa) con el form de esa ventana auto-abierto (findAutoOpenWindow respeta canJustify/no-justificada); "Ver" (justificada) y el pill del día abren sin auto-form. Test de regresión de source en `member-day-justify-direct` (61/61 con la tanda de baches) + tsc/eslint limpios.
- L7 (2026-10-13, textual del usuario): "aca aparece 2 veces jusitificar … hay que rediseñar que por dia aparezca una sola vez y de mejor mnaera"
- L8 (2026-10-13, ejecución): T7 (refinamiento) — se ELIMINÓ el botón Justificar/Ver por ventana (se repetía por fila) y se consolidó **UN "Justificar" por día** en el header del día, alineado a la derecha junto al neto, visible solo con ventanas pendientes (dayRows.length > 0); abre el modal del día completo (sin auto-form: la ventana se elige adentro). El plumbing `initialFormKey` se retiró de la vista (dead code); el pill "Justificado X" sigue abriendo el detalle. Test de source actualizado (UN botón por día, sin botón por ventana, sin initialFormKey): 84/84 en la tanda + tsc/eslint limpios.
- L9 (2026-10-13, textual del usuario): "toda esa linea del dia, se un poquito mas llamativa" (la línea del día: fecha + pendientes + exceso + neto + Justificar)
- L10 (2026-10-13, ejecución): T8 — la línea del día ahora es una BANDA tintada (`rounded-xl bg-foreground/[0.04] px-3 py-2`) con: fecha como **pill invertida** (bg-foreground/text-background), contador de pendientes como chip fuerte (bg-foreground/10), neto del día en text-base y el botón Justificar con más presencia (border-foreground/20 + bg-background sobre la banda). Evidencia: 58/58 en la tanda + tsc/eslint limpios.
