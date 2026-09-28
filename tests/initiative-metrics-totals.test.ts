/**
 * Agregado de tareas a nivel iniciativa (pedido usuario /seguimiento
 * 2026-09-24): por usuario ya se ve `tasksDone`; a nivel iniciativa se pide
 * el total y el promedio por usuario (total / cantidad de usuarios) como
 * encabezado del grupo ("X tareas en total · Y promedio por usuario").
 *
 * Cubre los puros `initiativeTaskTotals` + `formatInitiativeTaskSummary`
 * (`@/lib/services/baches-metrics`): la vista (`BachesInitiativeMetrics`,
 * compartida supervisor↔PM) los consume sin agregar al vuelo.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatInitiativeTaskSummary,
  initiativeTaskTotals,
} from "@/lib/services/baches-metrics";

describe("initiativeTaskTotals — total y promedio por usuario a nivel iniciativa", () => {
  it("suma las tareas y divide por la cantidad de usuarios", () => {
    assert.deepEqual(initiativeTaskTotals([{ tasksDone: 5 }, { tasksDone: 3 }]), {
      totalTasks: 8,
      avgPerUser: 4,
    });
  });

  it("un solo usuario: el promedio es su total", () => {
    assert.deepEqual(initiativeTaskTotals([{ tasksDone: 7 }]), {
      totalTasks: 7,
      avgPerUser: 7,
    });
  });

  it("sin usuarios: cero sin dividir por cero", () => {
    assert.deepEqual(initiativeTaskTotals([]), { totalTasks: 0, avgPerUser: 0 });
  });

  it("el promedio fraccionario no se trunca", () => {
    assert.deepEqual(initiativeTaskTotals([{ tasksDone: 5 }, { tasksDone: 2 }]), {
      totalTasks: 7,
      avgPerUser: 3.5,
    });
  });
});

describe("formatInitiativeTaskSummary — encabezado del grupo", () => {
  it("pinta total y promedio enteros", () => {
    assert.equal(
      formatInitiativeTaskSummary([{ tasksDone: 5 }, { tasksDone: 3 }]),
      "8 tareas en total · 4 promedio por usuario",
    );
  });

  it("singulariza una sola tarea y muestra 1 decimal en el promedio", () => {
    assert.equal(
      formatInitiativeTaskSummary([{ tasksDone: 1 }, { tasksDone: 2 }]),
      "3 tareas en total · 1.5 promedio por usuario",
    );
    assert.equal(
      formatInitiativeTaskSummary([{ tasksDone: 1 }]),
      "1 tarea en total · 1 promedio por usuario",
    );
  });

  it("sin usuarios: ceros legibles", () => {
    assert.equal(
      formatInitiativeTaskSummary([]),
      "0 tareas en total · 0 promedio por usuario",
    );
  });
});
