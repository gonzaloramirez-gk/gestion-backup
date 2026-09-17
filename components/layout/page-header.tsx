import type { ReactNode } from "react";

type PageHeaderProps = {
  title: string;
  description?: ReactNode;
  eyebrow?: string;
  actions?: ReactNode;
  /** Dense variant for operations boards: smaller title, less air. Defaults to false. */
  compact?: boolean;
};

/**
 * Consistent section header used by every capability page.
 */
export function PageHeader({ title, eyebrow, actions, compact = false }: PageHeaderProps) {
  return (
    <div className={compact ? "mb-2 flex flex-col gap-0.5" : "mb-8 flex flex-col gap-1"}>
      {eyebrow ? (
        <p
          className={
            compact
              ? "text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
              : "text-xs font-medium tracking-wide text-muted-foreground uppercase"
          }
        >
          {eyebrow}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1
            className={
              compact
                ? "text-xl font-semibold tracking-tight text-foreground"
                : "text-2xl font-semibold tracking-tight text-foreground sm:text-3xl"
            }
          >
            {title}
          </h1>
        </div>
        {actions ? (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </div>
  );
}
