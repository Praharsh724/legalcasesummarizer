import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isSupabaseAuthConfigured } from "@/lib/env";

const PUBLIC_PATHS = new Set([
  "/",
  "/login",
  "/signup",
  "/forgot-password",
  "/auth/callback",
]);

export async function middleware(request: NextRequest) {
  if (!isSupabaseAuthConfigured()) {
    return NextResponse.next();
  }

  let response = NextResponse.next({
    request: { headers: request.headers },
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Refresh and verify session via Supabase Auth server (never trust getSession alone)
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname, searchParams } = request.nextUrl;

  const buildRedirect = (targetPath: string, preserveSearch = false) => {
    const forwardedHost = request.headers.get("x-forwarded-host");
    const forwardedProto = request.headers.get("x-forwarded-proto") ?? "https";
    const origin =
      process.env.NODE_ENV !== "development" && forwardedHost
        ? `${forwardedProto}://${forwardedHost}`
        : request.nextUrl.origin;
    const search = preserveSearch ? request.nextUrl.search : "";
    return NextResponse.redirect(`${origin}${targetPath}${search}`);
  };

  // If Supabase OAuth falls back to /?code=..., forward to /auth/callback on the same origin
  if (pathname === "/" && searchParams.has("code") && !user) {
    return buildRedirect("/auth/callback", true);
  }

  if (!user && !PUBLIC_PATHS.has(pathname) && !pathname.startsWith("/api/")) {
    return buildRedirect("/login");
  }

  if (user && (pathname === "/login" || pathname === "/signup" || pathname === "/forgot-password")) {
    return buildRedirect("/");
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
