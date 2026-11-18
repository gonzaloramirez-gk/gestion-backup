# Remotos de git: solo `kelsoft`

**Fecha:** 2026-11-16
**Regla:** `main` se publica **únicamente** en `kelsoft/main`. `origin/main` está deprecado.

---

## Qué pasó (2026-11-16)

`main` (en `kelsoft`, el repo que despliega Vercel) tenía una regresión que dejó `/seguimiento` sin días para todas las planillas.

- **Causa:** `c36aeea` (2026-11-05) agregó `ingest` a `TICK_EXCLUDED` en `app/api/cron/jobs/route.ts`.
- **Por qué rompía:** el push de Apps Script inserta filas y **encola** fechas (`enqueueRecomputeDates`); el drenaje de esa cola vive en el job `ingest` (`drainRecomputeQueue`). Al excluirlo del tick, `task_recompute_queue` crecía sin límite y `task_daily_stats` quedaba vacía. `/seguimiento` arma los días desde esas stats, así que no mostraba nada. El panel de célula seguía funcionando porque lee `task_sheet_rows` crudo.
- **Fix:** `1dd96d9` (2026-11-16 11:13) saca `ingest` de la exclusión y lo deja con cadencia de 60 s.

## El otro riesgo, que no llegó a producción

`origin/main` tiene un commit (`14b0439`, "Redirección a gestion-gk") que agrega en `vercel.json`:

```json
"redirects": [{ "source": "/:path((?!api/analytics).*)", "destination": "https://gestion-gk.vercel.app/:path*" }]
```

Ese redirect pertenece al repo VIEJO (`tracker-gk`). Verificado: **`kelsoft/main` no lo tiene** y `14b0439` no está en su historia. Si se mergeaba, producción se redirigía a sí misma.

## Los dos remotos

| Remoto | Repo | Uso |
|---|---|---|
| `kelsoft` | `mejorasNetkel/supervisores-matcheador` | **Único** destino de `main`. Es el que despliega producción. |
| `origin-legacy` | `gonzzaramirez/Tracker-Interno` | Solo lectura histórica. **No** trae `main`. |

## Configuración aplicada

```
git remote rename origin origin-legacy
git config remote.pushDefault kelsoft
git config --add remote.origin-legacy.fetch "^refs/heads/main"
git update-ref -d refs/remotes/origin-legacy/main
```

Consecuencias:

- `git push` va a `kelsoft` por defecto.
- `main` trackea `kelsoft/main`.
- `git fetch origin-legacy` **no** trae `main`: el refspec negativo lo excluye.
- `git merge origin-legacy/main` falla porque la ref ya no existe. Para traerlo habría que pedirlo explícitamente saltando el refspec, y no hay motivo.

## Si hay que revertirlo

```
git config --unset-all remote.origin-legacy.fetch
git config --add remote.origin-legacy.fetch "+refs/heads/*:refs/remotes/origin-legacy/*"
git remote rename origin-legacy origin
git config --unset remote.pushDefault
git fetch origin
```

## Regla operativa

1. **La rama de producción es `kelsoft/main`.** Se trabaja y se publica solo ahí, salvo que el usuario indique otra rama para una tarea puntual.
2. Antes de commitear: `git fetch kelsoft` y confirmar que el árbol está sobre `kelsoft/main` y al día. Nunca partir de una `main` atrasada, nunca rebase, nunca force-push.
3. `migrations-supabase` es histórica: no recibe trabajo nuevo. Si tiene algo pendiente, se pasa a `kelsoft/main`.
4. No se mergea `origin-legacy/main` ni se hace cherry-pick de sus commits.
5. Las ramas que todavía trackean `origin-legacy/*` funcionan para fetch, pero para publicar hay que apuntarlas: `git branch --set-upstream-to=kelsoft/<rama>`.
6. Antes de tocar el tick del cron: `ingest` **no** se excluye. El comentario en `app/api/cron/jobs/route.ts` lo explica y el test de paridad de jobs lo cubre.
