import { NextRequest } from "next/server";
import { handleGetSummaries, handlePostSummary } from "@/lib/api/summaries-handler";

export async function GET(request: NextRequest) {
  return handleGetSummaries(request);
}

export async function POST(request: NextRequest) {
  return handlePostSummary(request);
}
