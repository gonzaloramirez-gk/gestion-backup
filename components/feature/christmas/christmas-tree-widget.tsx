"use client"

import { useEffect, useRef } from "react"

type ChristmasTreeApi = {
  mount: (options: Record<string, unknown>, svg: string) => void
}

const LOADER_SRC = "/christmas/site-tree/tree.js"
const TREE_SRC = "/christmas/site-tree/night.svg"

let loaderPromise: Promise<ChristmasTreeApi> | null = null
let treePromise: Promise<string> | null = null

function loadLoader(): Promise<ChristmasTreeApi> {
  if (loaderPromise) return loaderPromise

  loaderPromise = new Promise((resolve, reject) => {
    const existing = (window as unknown as { SiteChristmasTree?: ChristmasTreeApi }).SiteChristmasTree
    if (existing?.mount) {
      resolve(existing)
      return
    }

    const script = document.createElement("script")
    script.src = LOADER_SRC
    script.async = true
    script.onload = () => {
      const api = (window as unknown as { SiteChristmasTree?: ChristmasTreeApi }).SiteChristmasTree
      if (api?.mount) resolve(api)
      else reject(new Error("SiteChristmasTree loader did not expose mount()"))
    }
    script.onerror = () => reject(new Error("Could not load the Christmas tree loader"))
    document.body.appendChild(script)
  })

  return loaderPromise
}

function loadTree(): Promise<string> {
  if (!treePromise) {
    treePromise = fetch(TREE_SRC).then((response) => {
      if (!response.ok) throw new Error(`Could not load the Christmas tree (${response.status})`)
      return response.text()
    })
  }
  return treePromise
}

/**
 * The "night" tree from sitechristmastree.com, self-hosted.
 *
 * The loader and SVG are vendored (MIT) under public/christmas/site-tree so an
 * authenticated app never executes a mutable script from another origin. The
 * host is mounted inside this component, which keeps it in the person-area
 * stacking context (dialogs still win) and removes it on unmount. Snow is off,
 * so the tree stays decorative and does not intercept clicks.
 *
 * Adjust size / position / motion here. `size` is the rendered width in px.
 */
export function ChristmasTreeWidget() {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    const container = containerRef.current
    if (!container) return

    Promise.all([loadLoader(), loadTree()])
      .then(([api, svg]) => {
        if (cancelled) return
        api.mount(
          {
            el: container,
            side: "left",
            size: 176,
            motion: "lively",
            snow: false,
            always: true,
            gifts: 3,
            sleigh: true,
            x: 8,
          },
          svg,
        )
      })
      .catch(() => {
        // Decoration only: if the widget cannot load, the app renders normally.
      })

    return () => {
      cancelled = true
      document.getElementById("site-christmas-tree")?.remove()
    }
  }, [])

  // `hidden lg:block`: the fixed host lives inside this wrapper, so hiding the
  // wrapper hides the tree on narrow screens. `opacity-80` keeps it subtle.
  return <div ref={containerRef} className="hidden opacity-80 lg:block" />
}
