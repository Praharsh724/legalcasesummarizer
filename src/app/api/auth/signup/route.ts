import { createClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAuthConfig } from "@/lib/env";

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      email?: string;
      password?: string;
      fullName?: string;
    };

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";

    if (!email || !email.includes("@")) {
      return NextResponse.json(
        { error: "Please enter a valid email address." },
        { status: 400 }
      );
    }
    if (password.length < 6) {
      return NextResponse.json(
        { error: "Password must be at least 6 characters long." },
        { status: 400 }
      );
    }

    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceRoleKey) {
      return NextResponse.json(
        { fallbackToClientSignUp: true },
        { status: 200 }
      );
    }

    const { url } = getSupabaseAuthConfig();
    const adminClient = createClient(url, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: fullName ? { full_name: fullName } : undefined,
    });

    if (error) {
      const msg = error.message || "Could not create account.";
      const isDuplicate =
        msg.toLowerCase().includes("already") ||
        msg.toLowerCase().includes("registered") ||
        msg.toLowerCase().includes("exists");
      return NextResponse.json(
        {
          error: isDuplicate
            ? "An account with this email already exists. Please sign in instead."
            : msg,
        },
        { status: isDuplicate ? 409 : 400 }
      );
    }

    return NextResponse.json(
      {
        created: true,
        userId: data.user?.id ?? null,
      },
      { status: 201 }
    );
  } catch {
    return NextResponse.json(
      { error: "Could not complete registration." },
      { status: 500 }
    );
  }
}
