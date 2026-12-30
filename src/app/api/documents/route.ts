import { NextRequest } from "next/server";
import {
  handleListDocuments,
  handleUploadDocument,
} from "@/lib/api/documents-handler";

export async function GET(request: NextRequest) {
  return handleListDocuments(request);
}

export async function POST(request: NextRequest) {
  return handleUploadDocument(request);
}
