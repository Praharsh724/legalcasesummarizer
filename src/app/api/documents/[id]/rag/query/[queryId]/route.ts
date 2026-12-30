import { NextRequest } from "next/server";
import { handleGetDocumentRagQueryById } from "@/lib/api/documents-handler";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; queryId: string }> }
) {
  const { id, queryId } = await context.params;
  return handleGetDocumentRagQueryById(request, id, queryId);
}
