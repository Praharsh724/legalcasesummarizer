import { NextRequest } from "next/server";
import {
  handleAnalyzeDocumentById,
  handleCancelDocumentAnalysisById,
  handleGetDocumentAnalysisById,
} from "@/lib/api/documents-handler";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleGetDocumentAnalysisById(request, id);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleAnalyzeDocumentById(request, id);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleCancelDocumentAnalysisById(request, id);
}
