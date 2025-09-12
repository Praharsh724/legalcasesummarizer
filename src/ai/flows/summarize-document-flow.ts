'use server';
/**
 * @fileOverview A document summarization AI flow using RAG.
 *
 * - summarizeDocument - A function that handles the document summarization process.
 * - SummarizeDocumentInput - The input type for the summarizeDocument function.
 * - SummarizeDocumentOutput - The return type for the summarizeDocument function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';
import {pineconeIndex} from '@/ai/services/vector-store';
import {RecursiveCharacterTextSplitter} from 'langchain/text_splitter';
import {Document} from 'langchain/document';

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

    // 3. Generate embeddings and upsert to Pinecone
    const docEmbeddings = await ai.embed({
      content: docs.map(d => d.pageContent),
    });

    const vectors = docEmbeddings.map((embedding, i) => ({
      id: `doc-chunk-${i}`,
      values: embedding,
      metadata: {
        text: docs[i].pageContent,
      },
    }));

    const index = await pineconeIndex();
    await index.namespace('legal-summaries').deleteAll();
    await index.namespace('legal-summaries').upsert(vectors);

    // 4. Create a query embedding for the entire document to find relevant chunks
    // For summarization, a general query is effective.
    const query = 'Summarize the entire legal document';
    const queryEmbedding = await ai.embed({content: query});

    // 5. Query Pinecone
    const queryResponse = await index.namespace('legal-summaries').query({
      vector: queryEmbedding,
      topK: 5, // Retrieve top 5 most relevant chunks
      includeMetadata: true,
    });

    // 6. Augment Prompt and Generate Summary
    const context = queryResponse.matches
      .map(match => match.metadata?.text)
      .join('\n---\n');
      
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
