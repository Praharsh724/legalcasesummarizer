import { NextRequest } from "next/server";
import { handleRagQuery } from "@/lib/api/rag-handler";

export async function POST(request: NextRequest) {
  return handleRagQuery(request);
}
