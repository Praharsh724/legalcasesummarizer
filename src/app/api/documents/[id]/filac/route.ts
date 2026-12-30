import { NextRequest } from "next/server";
import {
  handleGenerateFilacById,
  handleGetFilacById,
} from "@/lib/api/documents-handler";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleGetFilacById(request, id);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return handleGenerateFilacById(request, id);
}
