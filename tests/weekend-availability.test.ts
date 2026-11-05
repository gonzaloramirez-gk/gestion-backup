import { it } from "node:test"
import assert from "node:assert/strict"
import { candidateAvailability, parseAvailableDays, type AvailabilityDay } from "@/lib/domain/weekend-availability"

it("exact voted days drive pool and drop eligibility without inventing holiday votes", () => {
  const window = ["saturday", "sunday", "monday"] as const
  assert.deepEqual(candidateAvailability({ choice: "monday", availableDays: ["monday"] }, [...window]), ["monday"])
  assert.deepEqual(candidateAvailability({ choice: "saturday", availableDays: ["saturday", "monday"] }, [...window]), ["saturday", "monday"])
  assert.deepEqual(candidateAvailability({ choice: "sunday", availableDays: ["sunday", "monday"] }, [...window]), ["sunday", "monday"])
  assert.deepEqual(candidateAvailability({ choice: "both", availableDays: [...window] }, [...window]), [...window])
  assert.deepEqual(candidateAvailability({ choice: "saturday" }, [...window]), ["saturday", "monday"])
  assert.deepEqual(candidateAvailability({ choice: "none", isSupervisor: true }, [...window]), [...window])
})
it("old or malformed rows fall back safely", () => {
  assert.equal(parseAvailableDays(null), null)
  assert.equal(parseAvailableDays("oops"), null)
  assert.equal(parseAvailableDays('["wednesday"]'), null)
  assert.deepEqual(parseAvailableDays('["tuesday"]'), ["tuesday"])
  assert.deepEqual(parseAvailableDays('["monday"]'), ["monday"])
})

it("candidato manual de un día extra (lunes/martes) solo aparece ese día", () => {
  const window: AvailabilityDay[] = ["saturday", "sunday", "monday", "tuesday"]
  assert.deepEqual(candidateAvailability({ choice: "tuesday" }, window), ["tuesday"])
  assert.deepEqual(candidateAvailability({ choice: "monday" }, window), ["monday"])
  assert.deepEqual(candidateAvailability({ choice: "friday" }, window), [])
})
