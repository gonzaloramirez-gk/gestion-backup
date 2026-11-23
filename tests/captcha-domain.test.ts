import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  aggregateCaptchaUserDay,
  buildCaptchaSessions,
  captchaNotJoined,
  captchaSupervisorSets,
  captchaUnixToArtDate,
  classifyCaptchaReason,
  describeCaptchaSession,
  hourlyCaptchaCompleted,
  joinCaptchaWithRoster,
  rankCaptchaCompleted,
  rankCaptchaCompletedPlusBanned,
  rankCaptchaFlagged,
  halfHourCaptchaCompleted,
  splitCaptchaSupervisors,
} from "../lib/domain/captcha";

describe("captcha domain", () => {
  it("classifies known reasons and groups unknown as other", () => {
    assert.equal(classifyCaptchaReason("solved"), "completed");
    assert.equal(classifyCaptchaReason("timed_out"), "timed_out");
    assert.equal(classifyCaptchaReason("phone_banned"), "banned");
    assert.equal(classifyCaptchaReason("Banned profile"), "banned");
    assert.equal(classifyCaptchaReason("banned_profile"), "banned");
    assert.equal(classifyCaptchaReason("weird"), "other");
  });

  it("maps unix float to ART date", () => {
    // 2026-10-07T14:02:47Z == 11:02 ART same day.
    assert.equal(captchaUnixToArtDate(1791384662.01341), "2026-10-07");
    assert.equal(captchaUnixToArtDate(null), null);
  });

  it("aggregates per-user day stats with first seen", () => {
    const rows = aggregateCaptchaUserDay([
      {
        id: "a",
        phone_id: "p1",
        host: "armcloud",
        provider: "armcloud",
        completion_reason: "solved",
        completed_by: "Juan.Revay@grupokelsoft.com",
        created_at: 1791384662.01341,
        claimed_at: 1791384668.35501,
        completed_at: 1791384757.39403,
      },
      {
        id: "b",
        phone_id: "p2",
        host: "armcloud",
        provider: "armcloud",
        completion_reason: "phone_banned",
        completed_by: "juan.revay@grupokelsoft.com",
        created_at: 1791384700,
        claimed_at: 1791384710,
        completed_at: 1791384720,
      },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, "juan.revay@grupokelsoft.com");
    assert.equal(rows[0].taken, 2);
    assert.equal(rows[0].completed, 1);
    assert.equal(rows[0].banned, 1);
    assert.ok(rows[0].firstSeenIso);
  });

  it("joins roster by email and ranks by celula", () => {
    const stats = aggregateCaptchaUserDay([
      {
        id: "a",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "solved",
        completed_by: "a@grupokelsoft.com",
        created_at: 1791384662,
        claimed_at: 1791384668,
        completed_at: 1791384757,
      },
    ]);
    const { ranked, unmapped } = joinCaptchaWithRoster(stats, [
      { email: "a@grupokelsoft.com", personId: "a", displayName: "A", picture: "pic", celula: "Celula 1" },
    ]);
    assert.equal(ranked.length, 1);
    assert.equal(unmapped.length, 0);
    assert.equal(rankCaptchaCompleted(ranked, "Celula 1").length, 1);
    assert.equal(rankCaptchaCompleted(ranked, "Celula 2").length, 0);
    assert.equal(rankCaptchaFlagged(ranked, "banned", null).length, 0);
  });

  it("ranks by completed plus banned total", () => {
    const rows = [
      {
        email: "solo-completed@grupokelsoft.com",
        taken: 5,
        completed: 5,
        timedOut: 0,
        banned: 0,
        other: 0,
        firstSeenIso: null,
        avgWaitSeconds: null,
        avgResolveSeconds: null,
        displayName: "Solo Completed",
        picture: null,
        personId: "a",
        celula: null,
      },
      {
        email: "mixto@grupokelsoft.com",
        taken: 7,
        completed: 2,
        timedOut: 0,
        banned: 5,
        other: 0,
        firstSeenIso: null,
        avgWaitSeconds: null,
        avgResolveSeconds: null,
        displayName: "Mixto",
        picture: null,
        personId: "b",
        celula: null,
      },
    ];
    const ranked = rankCaptchaCompletedPlusBanned(rows, null);
    assert.equal(ranked[0].email, "mixto@grupokelsoft.com");
    assert.equal(ranked[1].email, "solo-completed@grupokelsoft.com");
  });

  it("manual link rescues unmapped emails via personId", () => {
    const stats = aggregateCaptchaUserDay([
      {
        id: "m",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "solved",
        completed_by: "externo@grupokelsoft.com",
        created_at: 1791384662,
        claimed_at: 1791384668,
        completed_at: 1791384757,
      },
    ]);
    const roster = [
      { email: "otra@grupokelsoft.com", personId: "p1", displayName: "Real", picture: null, celula: "Celula 1" },
    ];
    const auto = joinCaptchaWithRoster(stats, roster);
    assert.equal(auto.unmapped.length, 1);
    const manual = joinCaptchaWithRoster(stats, roster, new Map([["externo@grupokelsoft.com", "p1"]]));
    assert.equal(manual.unmapped.length, 0);
    assert.equal(manual.ranked.length, 1);
    assert.equal(manual.ranked[0].displayName, "Real");
  });

  it("buckets completed per ART hour", () => {
    const buckets = hourlyCaptchaCompleted([
      {
        id: "a",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "solved",
        completed_by: "a@grupokelsoft.com",
        created_at: 1791384662,
        claimed_at: 1791384668,
        completed_at: 1791384757,
      },
      {
        id: "b",
        phone_id: null,
        host: null,
        provider: null,
        completion_reason: "timed_out",
        completed_by: "a@grupokelsoft.com",
        created_at: 1791384662,
        claimed_at: 1791384668,
        completed_at: 1791384757,
      },
    ]);
    assert.equal(buckets.length, 24);
    assert.equal(
      buckets.reduce((acc, b) => acc + b.completed, 0),
      1,
    );
  });

  it("lists roster members with no activity", () => {
    const missing = captchaNotJoined(
      [
        { email: "a@grupokelsoft.com", personId: "a", displayName: "A", picture: null, celula: "Celula 1" },
        { email: "b@grupokelsoft.com", personId: "b", displayName: "B", picture: null, celula: "Celula 1" },
      ],
      new Set(["a@grupokelsoft.com"]),
      "Celula 1",
    );
    assert.equal(missing.length, 1);
    assert.equal(missing[0].email, "b@grupokelsoft.com");
  });

  it("groups completed into active-window 30-minute buckets", () => {
    const buckets = halfHourCaptchaCompleted([
      "2026-10-07T12:05:00.000Z",
      "2026-10-07T12:20:00.000Z",
      "2026-10-07T13:10:00.000Z",
      null,
    ]);
    assert.deepEqual(
      buckets.map((b) => b.label),
      ["09:00", "09:30", "10:00"],
    );
    assert.deepEqual(
      buckets.map((b) => b.completed),
      [2, 0, 1],
    );
    assert.deepEqual(halfHourCaptchaCompleted([null]), []);
  });

  it("splits supervisors to the bottom by personId or email", () => {
    const ranked = [
      {
        email: "worker@grupokelsoft.com",
        taken: 2,
        completed: 2,
        timedOut: 0,
        banned: 0,
        other: 0,
        firstSeenIso: null,
        avgWaitSeconds: null,
        avgResolveSeconds: null,
        displayName: "Worker",
        picture: null,
        personId: "worker",
        celula: "Celula 1",
      },
      {
        email: "sofia.lobello@grupokelsoft.com",
        taken: 5,
        completed: 5,
        timedOut: 0,
        banned: 0,
        other: 0,
        firstSeenIso: null,
        avgWaitSeconds: null,
        avgResolveSeconds: null,
        displayName: "Sofia Lobello",
        picture: null,
        personId: "sofia.lobello",
        celula: "Celula 1",
      },
    ];
    const split = splitCaptchaSupervisors(ranked, [], new Set(["sofia.lobello"]), new Set());
    assert.equal(split.workers.length, 1);
    assert.equal(split.supervisors.length, 1);
    assert.equal(split.supervisors[0].email, "sofia.lobello@grupokelsoft.com");
  });

  it("ordena el ranking de supervisores por completed + banned", () => {
    const row = (email: string, completed: number, banned: number) => ({
      email,
      taken: completed + banned,
      completed,
      timedOut: 0,
      banned,
      other: 0,
      firstSeenIso: null,
      avgWaitSeconds: null,
      avgResolveSeconds: null,
      displayName: email.split("@")[0],
      picture: null,
      personId: email.split("@")[0],
      celula: "Celula 1",
    });
    const ranked = [
      row("solo-completed@grupokelsoft.com", 3, 0),
      row("con-baneos@grupokelsoft.com", 0, 5),
    ];
    const split = splitCaptchaSupervisors(
      ranked,
      [],
      new Set(["solo-completed", "con-baneos"]),
      new Set(),
    );
    assert.deepEqual(
      split.supervisors.map((entry) => entry.email),
      ["con-baneos@grupokelsoft.com", "solo-completed@grupokelsoft.com"],
      "5 banned pesa más que 3 completed",
    );
  });

  it("classifies supervisors by slack_email even when the username is not an email", () => {
    const sets = captchaSupervisorSets([
      { username: "antonella.rossi@grupokelsoft.com" },
      { username: "gonza", slackEmail: "gonzalo.ramirez@grupokelsoft.com" },
      { username: "Gonzalo Ramirez" },
    ]);
    assert.ok(sets.emails.has("antonella.rossi@grupokelsoft.com"));
    assert.ok(sets.emails.has("gonzalo.ramirez@grupokelsoft.com"));
    assert.ok(sets.personIds.has("gonza"));
    assert.ok(sets.personIds.has("gonzalo.ramirez"));
    // El caso real: tareas de captchas con el email corporativo, persona "test".
    const ranked = [
      {
        email: "gonzalo.ramirez@grupokelsoft.com",
        taken: 19,
        completed: 0,
        timedOut: 19,
        banned: 0,
        other: 0,
        firstSeenIso: null,
        avgWaitSeconds: null,
        avgResolveSeconds: null,
        displayName: "test",
        picture: null,
        personId: "test",
        celula: "Celula 5",
      },
    ];
    const split = splitCaptchaSupervisors(ranked, [], sets.personIds, sets.emails);
    assert.equal(split.workers.length, 0, "no queda en el ranking general");
    assert.equal(split.supervisors.length, 1, "aparece en el ranking de supervisores");
    assert.equal(split.supervisors[0].email, "gonzalo.ramirez@grupokelsoft.com");
  });

  it("pm-plataforma sin usuario vinculado queda en el ranking de supervisores", () => {
    // Cuenta de supervisión sin fila en `users` ni link manual: el email está
    // hardcodeado en captchaSupervisorSets para que no caiga en "sin célula".
    const sets = captchaSupervisorSets([]);
    assert.ok(sets.emails.has("pm-plataforma@grupokelsoft.com"));
    const split = splitCaptchaSupervisors(
      [],
      [
        {
          email: "pm-plataforma@grupokelsoft.com",
          taken: 8,
          completed: 6,
          timedOut: 0,
          banned: 2,
          other: 0,
          firstSeenIso: null,
          avgWaitSeconds: null,
          avgResolveSeconds: null,
        },
      ],
      sets.personIds,
      sets.emails,
    );
    assert.equal(split.unmappedRest.length, 0, "no queda para vincular a mano");
    assert.equal(split.supervisors.length, 1);
    assert.equal(split.supervisors[0].email, "pm-plataforma@grupokelsoft.com");
    assert.equal(split.supervisors[0].completed + split.supervisors[0].banned, 8);
  });

  it("chains sessions with 120s bridges and 10min gate", () => {
    const base = Date.UTC(2026, 9, 7, 12, 0, 0);
    const task = (startMin: number, durSec: number) => ({
      claimedMs: base + startMin * 60000,
      completedMs: base + startMin * 60000 + durSec * 1000,
    });
    // 12 tasks of 50s every minute: 12 min straight.
    const burst = Array.from({ length: 12 }, (_, i) => task(i, 50));
    // A short burst of 3 (3 min) after a 10 min pause.
    const short = [task(30, 50), task(31, 50), task(32, 50)];
    const sessions = buildCaptchaSessions([...burst, ...short]);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].taskCount, 12);
    assert.ok(sessions[0].endMs - sessions[0].startMs >= 600000);
    assert.ok(describeCaptchaSession(sessions[0]).startsWith("Captcha: 12 tareas"));
  });

  it("ignores invalid entries and lone short tasks", () => {
    assert.deepEqual(buildCaptchaSessions([{ claimedMs: null, completedMs: null }]), []);
    assert.deepEqual(
      buildCaptchaSessions([{ claimedMs: 1000, completedMs: 1000 + 60 * 1000 }]),
      [],
    );
  });
});
