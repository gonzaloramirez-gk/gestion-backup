<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Rama de producción: `kelsoft/main`

**Regla única.** La rama de producción es `kelsoft/main`. Todo lo que se despliega sale de ahí.

- Se trabaja y se publica **solo en `kelsoft/main`**, salvo que el usuario indique explícitamente otra rama para una tarea puntual.
- Si una tarea necesita otra rama, se avisa al usuario y se integra en `kelsoft/main` antes de darla por terminada.
- Antes de commitear: `git fetch kelsoft` y confirmar que el árbol está sobre `kelsoft/main` y al día. Nunca partir de una `main` atrasada, nunca rebase, nunca force-push.
- El remoto `origin` está deprecado (ver `docs/git-workflow.md`): no se publica ahí.
- `migrations-supabase` es una rama histórica. No recibe trabajo nuevo; si tiene algo pendiente, se pasa a `kelsoft/main`.
