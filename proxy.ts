import { NextResponse, type NextRequest } from "next/server"

export function proxy(request: NextRequest) {
  const session = request.cookies.get("session")?.value
  const pathname = request.nextUrl.pathname
  const isLogin = pathname === "/login"
  // Cron endpoints authenticate via CRON_SECRET header (the route itself
  // returns 401 when it's missing/wrong), not via session cookie.
  const isCron = pathname.startsWith("/api/cron/")

  if (!session && !isLogin && !isCron) {
    return NextResponse.redirect(new URL("/login", request.url))
  }

  if (session && isLogin) {
    return NextResponse.redirect(new URL("/", request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/((?!_next|favicon).*)"],
}
