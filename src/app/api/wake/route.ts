import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const WAKE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Cache-Control",
  "Access-Control-Max-Age": "86400",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: WAKE_HEADERS,
  });
}

export async function GET() {
  return NextResponse.json(
    {
      status: "ready",
      service: "LegalAssist",
      timestamp: new Date().toISOString(),
    },
    {
      status: 200,
      headers: WAKE_HEADERS,
    }
  );
}
