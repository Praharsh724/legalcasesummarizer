import { NextRequest } from "next/server";
import {
  handleDeleteDocumentById,
  handleGetDocumentById,
} from "@/lib/api/documents-handler";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleGetDocumentById(request, id);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleDeleteDocumentById(request, id);
}
