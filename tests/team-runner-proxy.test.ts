import assert from "node:assert/strict"
import { it } from "node:test"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { config } from "@/proxy"

it("serves KelRun sprites without a staff cookie but keeps the game and APIs protected", () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })
  assert.equal(matches("/team-runner/obstacles/tree.webp"), false)
  assert.equal(matches("/mis-tareas/kelrun"), true)
  assert.equal(matches("/api/team-runner/obstacles/tree.webp"), true)
  assert.equal(matches("/team-runner/obstacles/private"), true)
})
