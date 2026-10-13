"use client";

import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { BotIcon, KeyRoundIcon, Loader2Icon, NetworkIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { changePasswordAction } from "@/lib/actions/auth";
import {
  getCaptchaSessionStatusAction,
  saveCaptchaSessionAction,
  updateCelulaAction,
  updateSlackEmailAction,
} from "@/lib/actions/profile";
import { NotificationPrefs } from "@/components/feature/notification-prefs";
import type { UserRole } from "@/lib/domain";

type ProfileFormProps = {
  username: string;
  role: UserRole;
  initialCelula: string;
  /** Email corporativo cargado para los DM de Slack (baches de su célula). */
  initialSlackEmail: string;
  /** Células disponibles (para las prefs del PM). */
  celulas?: string[];
};

/**
 * Profile settings: cell name (shown to the PM) and password change.
 * The cell section is supervisor-only — the PM has no cell of their own.
 */
export function ProfileForm({
  username,
  role,
  initialCelula,
  initialSlackEmail,
  celulas = [],
}: ProfileFormProps) {
  const [celula, setCelula] = useState(initialCelula);
  const [slackEmail, setSlackEmail] = useState(initialSlackEmail);
  const [current, setCurrent] = useState("");
  const [newPw, setNewPw] = useState("");
  const [cookie0, setCookie0] = useState("");
  const [cookie1, setCookie1] = useState("");
  const [captchaStatus, setCaptchaStatus] = useState<{
    artDate: string;
    hasToken: boolean;
    lastTickAt: string | null;
    lastStatus: string | null;
    lastFetched: number;
    lastInserted: number;
  } | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    if (role !== "supervisor") return;
    getCaptchaSessionStatusAction().then(setCaptchaStatus, () => null);
  }, [role]);

  function saveCelula() {
    startTransition(async () => {
      const result = await updateCelulaAction(celula);
      if (result.ok) {
        toast.success(
          result.celula
            ? `Célula guardada: ${result.celula}`
            : "Célula eliminada",
        );
        setCelula(result.celula ?? "");
      } else {
        toast.error(result.error);
      }
    });
  }

  function saveSlackEmail() {
    startTransition(async () => {
      const result = await updateSlackEmailAction(slackEmail);
      if (result.ok) {
        toast.success(
          result.email ? "Email de Slack guardado" : "Email de Slack eliminado",
        );
        setSlackEmail(result.email ?? "");
      } else {
        toast.error(result.error);
      }
    });
  }

  function saveCaptchaSession() {
    startTransition(async () => {
      const result = await saveCaptchaSessionAction(cookie0, cookie1);
      if (result.ok) {
        toast.success(`Token de hoy guardado — el tick arranca cada 10 min`);
        setCookie0("");
        setCookie1("");
        getCaptchaSessionStatusAction().then(setCaptchaStatus, () => null);
      } else {
        toast.error(result.error);
      }
    });
  }

  function submitPassword() {
    startTransition(async () => {
      const result = await changePasswordAction(current, newPw);
      if (result.ok) {
        toast.success("Contraseña actualizada");
        setCurrent("");
        setNewPw("");
      } else {
        toast.error(result.error);
      }
    });
  }

  return (
    <div className="mx-auto w-full max-w-lg space-y-6 pt-8">
      <div>
        <h1 className="text-lg font-semibold text-foreground">Perfil</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {username} — definí el nombre de tu célula y cambiá tu contraseña.
        </p>
      </div>

      {role === "supervisor" ? (
        <section
          aria-labelledby="profile-celula-heading"
          className="space-y-4 rounded-2xl bg-muted/40 p-4"
        >
          <div>
            <h2
              id="profile-celula-heading"
              className="text-sm font-semibold text-foreground"
            >
              Célula
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              El nombre que ve la Project Manager junto a tu equipo (ej: “Celula
              5”).
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-celula">Nombre de la célula</Label>
            <Input
              id="profile-celula"
              value={celula}
              onChange={(event) => setCelula(event.target.value)}
              placeholder="Celula 5"
              maxLength={40}
            />
          </div>
          <Button onClick={saveCelula} disabled={isPending}>
            {isPending ? (
              <Loader2Icon
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <NetworkIcon className="size-4" aria-hidden />
            )}
            Guardar célula
          </Button>
        </section>
      ) : null}

      {role === "supervisor" ? (
        <section
          aria-labelledby="profile-slack-email-heading"
          className="space-y-4 rounded-2xl bg-muted/40 p-4"
        >
          <div>
            <h2
              id="profile-slack-email-heading"
              className="text-sm font-semibold text-foreground"
            >
              Email de Slack
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              aviso por Slack los baches de más de 25 minutos de la célula (y
              cada 5 minutos si la ausencia continúa).
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-slack-email">Email de Slack</Label>
            <Input
              id="profile-slack-email"
              type="email"
              value={slackEmail}
              onChange={(event) => setSlackEmail(event.target.value)}
              placeholder="nombre@grupokelsoft.com"
              maxLength={120}
            />
          </div>
          <Button onClick={saveSlackEmail} disabled={isPending}>
            {isPending ? (
              <Loader2Icon
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <NetworkIcon className="size-4" aria-hidden />
            )}
            Guardar email
          </Button>
        </section>
      ) : null}

      <NotificationPrefs isPm={role === "pm"} celulas={celulas} />

      {role === "supervisor" ? (
        <section
          aria-labelledby="profile-captcha-heading"
          className="space-y-4 rounded-2xl bg-muted/40 p-4"
        >
          <div>
            <h2
              id="profile-captcha-heading"
              className="text-sm font-semibold text-foreground"
            >
              Token diario de captcha
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Pegá los 2 cookies de sesión al comienzo del día. El primer
              guardado habilita el tick cada 10 min; sin token no se consulta
              nada.
            </p>
          </div>
          {captchaStatus ? (
            <p className="text-xs text-muted-foreground">
              Hoy {captchaStatus.artDate}:{" "}
              {captchaStatus.hasToken ? "token cargado" : "sin token — el worker está frenado"}
              {captchaStatus.lastTickAt
                ? ` · último tick ${captchaStatus.lastTickAt} (${captchaStatus.lastStatus ?? "—"}, +${captchaStatus.lastInserted}/${captchaStatus.lastFetched})`
                : ""}
            </p>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="profile-captcha-0">AWSELBAuthSessionCookie-0</Label>
            <Input
              id="profile-captcha-0"
              type="password"
              value={cookie0}
              onChange={(event) => setCookie0(event.target.value)}
              placeholder="Pegar valor del cookie 0"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-captcha-1">AWSELBAuthSessionCookie-1</Label>
            <Input
              id="profile-captcha-1"
              type="password"
              value={cookie1}
              onChange={(event) => setCookie1(event.target.value)}
              placeholder="Pegar valor del cookie 1"
              autoComplete="off"
            />
          </div>
          <Button onClick={saveCaptchaSession} disabled={isPending}>
            {isPending ? (
              <Loader2Icon
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <BotIcon className="size-4" aria-hidden />
            )}
            Guardar token de hoy
          </Button>
        </section>
      ) : null}

      <section
        aria-labelledby="profile-password-heading"
        className="space-y-4 rounded-2xl bg-muted/40 p-4"
      >
        <div>
          <h2
            id="profile-password-heading"
            className="text-sm font-semibold text-foreground"
          >
            Contraseña
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Cambiá tu contraseña de acceso.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="profile-current">Contraseña actual</Label>
          <Input
            id="profile-current"
            type="password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="profile-new">Nueva contraseña</Label>
          <Input
            id="profile-new"
            type="password"
            value={newPw}
            onChange={(e) => setNewPw(e.target.value)}
            placeholder="Mínimo 4 caracteres"
          />
        </div>
        <Button
          onClick={submitPassword}
          disabled={isPending || !current || !newPw}
        >
          {isPending ? (
            <Loader2Icon
              className="size-4 motion-safe:animate-spin"
              aria-hidden
            />
          ) : (
            <KeyRoundIcon className="size-4" aria-hidden />
          )}
          Cambiar contraseña
        </Button>
      </section>
    </div>
  );
}
