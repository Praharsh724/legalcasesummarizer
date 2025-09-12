'use server';
/**
 * @fileOverview A document summarization AI flow using RAG.
 *
 * - summarizeDocument - A function that handles the document summarization process.
 * - SummarizeDocumentInput - The input type for the summarizeDocument function.
 * - SummarizeDocumentOutput - The return type for the summarizeDocument function.
 */

import {genkit} from 'genkit';
import {googleAI} from '@genkit-ai/googleai';
import {z} from 'zod';
import {RecursiveCharacterTextSplitter} from 'langchain/text_splitter';
import {Document} from 'langchain/document';

const ai = genkit({
  plugins: [googleAI()],
  embedder: 'googleai/text-embedding-004',
});

// Define input and output schemas
const SummarizeDocumentInputSchema = z.object({
  documentDataUri: z
    .string()
    .describe(
      "A document to be summarized, as a data URI that must include a MIME type and use Base64 encoding. Expected format: 'data:<mimetype>;base64,<encoded_data>'."
    ),
});
export type SummarizeDocumentInput = z.infer<typeof SummarizeDocumentInputSchema>;

const SummarizeDocumentOutputSchema = z.object({
  facts: z.string().describe('The facts of the case.'),
  issues: z.string().describe('The legal issues presented in the case.'),
  law: z.string().describe('The applicable laws and legal principles.'),
  analysis: z.string().describe('The analysis and reasoning of the court.'),
  conclusion: z.string().describe('The conclusion or holding of the court.'),
  proofs: z.string().describe('The proofs or evidence cited from the document.'),
});
export type SummarizeDocumentOutput = z.infer<typeof SummarizeDocumentOutputSchema>;

// Exported wrapper function
export async function summarizeDocument(input: SummarizeDocumentInput): Promise<SummarizeDocumentOutput> {
  return summarizeDocumentFlow(input);
}

// RAG-based summarization prompt
const ragPrompt = ai.definePrompt({
  name: 'summarizeDocumentRagPrompt',
  input: {
    schema: z.object({
      context: z.string(),
    }),
  },
  output: {schema: SummarizeDocumentOutputSchema},
  prompt: `You are a legal assistant. Based *only* on the context provided, summarize the document. The summary should be no more than 200 words.

Structure your response with the following sections:
- Facts: The relevant facts of the case.
- Issues: The legal questions addressed.
- Law: The laws and rules applied.
- Analysis: The reasoning and analysis.
- Conclusion: The final decision or outcome.
- Proofs: The specific evidence and citations from the document that support your summary.

Context:
{{{context}}}
`,
});

// Main Genkit flow
const summarizeDocumentFlow = ai.defineFlow(
  {
    name: 'summarizeDocumentFlow',
    inputSchema: SummarizeDocumentInputSchema,
    outputSchema: SummarizeDocumentOutputSchema,
  },
  async ({documentDataUri}) => {
    // 1. Parse document content
    const {buffer, mimeType} = dataUriToBuffer(documentDataUri);
    let text: string;
    if (mimeType.includes('pdf')) {
      const PDFParser = (await import('pdf2json')).default;
      const pdfParser = new PDFParser();
      text = await new Promise((resolve, reject) => {
        pdfParser.on('pdfParser_dataError', errData =>
          reject(new Error(errData.parserError))
        );
        pdfParser.on('pdfParser_dataReady', () => {
          resolve((pdfParser as any).getRawTextContent());
        });
        pdfParser.parseBuffer(buffer);
      });
    } else if (
      mimeType.includes('word') ||
      mimeType.includes('vnd.openxmlformats-officedocument.wordprocessingml.document')
    ) {
      const mammoth = (await import('mammoth')).default;
      const {value} = await mammoth.extractRawText({buffer});
      text = value;
    } else {
      throw new Error(`Unsupported document type: ${mimeType}`);
    }

    // 2. Split text into chunks
    const splitter = new RecursiveCharacterTextSplitter({
      chunkSize: 1000,
      chunkOverlap: 100,
    });
    const docs = await splitter.splitDocuments([
      new Document({pageContent: text}),
    ]);
    const chunks = docs.map(d => d.pageContent);

    // 3. Generate embeddings for chunks and query
    const query = 'Summarize the entire legal document';
    const textEmbedding004 = googleAI.embedder('text-embedding-004');
    const [docEmbeddings, queryEmbedding] = await Promise.all([
      ai.embed({model: textEmbedding004, content: chunks}),
      ai.embed({model: textEmbedding004, content: query}),
    ]);

    // 4. Find most relevant chunks in-memory
    const topK = 5;
    const similarities = docEmbeddings.map(docEmbedding =>
      cosineSimilarity(docEmbedding, queryEmbedding)
    );
    const context = similarities
      .map((similarity, index) => ({similarity, index}))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK)
      .map(item => chunks[item.index])
      .join('\n---\n');

    // 5. Augment Prompt and Generate Summary
    const {output} = await ragPrompt({context});
    return output!;
  }
);

// Helper to convert data URI to buffer
function dataUriToBuffer(dataUri: string) {
  const data = dataUri.split(',')[1];
  const mimeType = dataUri.split(';')[0].split(':')[1];
  const buffer = Buffer.from(data, 'base64');
  return {buffer, mimeType};
}

// Helper for cosine similarity
function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must have the same length');
  }
  let dotProduct = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    magA += vecA[i] * vecA[i];
    magB += vecB[i] * vecB[i];
  }
  magA = Math.sqrt(magA);
  magB = Math.sqrt(magB);
  if (magA === 0 || magB === 0) {
    return 0;
  }
  return dotProduct / (magA * magB);
}
