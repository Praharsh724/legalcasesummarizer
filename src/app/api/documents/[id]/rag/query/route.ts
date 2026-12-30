import { NextRequest } from "next/server";
import { handleDocumentRagQueryById } from "@/lib/api/documents-handler";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleDocumentRagQueryById(request, id);
}
