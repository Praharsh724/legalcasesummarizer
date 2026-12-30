import { NextRequest } from "next/server";
import {
  handleGetDocumentIndexStatusById,
  handleIndexDocumentById,
} from "@/lib/api/documents-handler";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleGetDocumentIndexStatusById(request, id);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleIndexDocumentById(request, id);
}
