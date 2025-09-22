'use server';
/**
 * @fileOverview A document summarization AI flow.
 *
 * - summarizeDocument - A function that handles the document summarization process.
 * - SummarizeDocumentInput - The input type for the summarizeDocument function.
 * - SummarizeDocumentOutput - The return type for the summarizeDocument function.
 */

import {genkit} from 'genkit';
import {googleAI} from '@genkit-ai/googleai';
import {z} from 'zod';
import {RecursiveCharacterTextSplitter} from 'langchain/text_splitter';
import mammoth from 'mammoth';
import PdfParser from 'pdf2json';

const ai = genkit({
  plugins: [googleAI()],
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
});
export type SummarizeDocumentOutput = z.infer<typeof SummarizeDocumentOutputSchema>;

// Exported wrapper function
export async function summarizeDocument(input: SummarizeDocumentInput): Promise<SummarizeDocumentOutput> {
  return summarizeDocumentFlow(input);
}

// Prompt to summarize a chunk of the document
const summarizeChunkPrompt = ai.definePrompt({
  name: 'summarizeChunkPrompt',
  model: 'googleai/gemini-1.5-flash-latest',
  input: {
    schema: z.object({
      chunk: z.string(),
    }),
  },
  output: {
    schema: z.object({
      summary: z.string(),
    }),
  },
  prompt: `You are a legal assistant. The following text is a chunk from a larger legal document. Your task is to extract and summarize the key information from this chunk. Focus on facts, legal arguments, and conclusions.

Document Chunk:
{{{chunk}}}
`,
});

// Prompt to combine chunk summaries into a final, structured summary
const finalSummarizePrompt = ai.definePrompt({
  name: 'finalSummarizePrompt',
  model: 'googleai/gemini-1.5-flash-latest',
  input: {
    schema: z.object({
      summaries: z.string(),
    }),
  },
  output: {schema: SummarizeDocumentOutputSchema},
  prompt: `You are a legal assistant. You have been provided with a series of summaries from a legal document. Your task is to synthesize these summaries into a single, comprehensive overview.

Based *only* on the summaries provided, structure your response with the following sections:
- Facts: The relevant facts of the case.
- Issues: The legal questions addressed.
- Law: The laws and rules applied.
- Analysis: The reasoning and analysis.
- Conclusion: The final decision or outcome.

Summaries:
{{{summaries}}}
`,
});

// Main Genkit flow
const summarizeDocumentFlow = ai.defineFlow(
  {
    name: 'summarizeDocumentFlow',
    inputSchema: SummarizeDocumentInputSchema,
    outputSchema: SummarizeDocumentOutputSchema,
  },
  async (input) => {
    // 1. Extract text from the document
    const { documentDataUri } = input;
    const [header, base64Data] = documentDataUri.split(',');
    const mimeType = header.match(/:(.*?);/)?.[1];
    const buffer = Buffer.from(base64Data, 'base64');
    let text = '';

    try {
      if (mimeType === 'application/pdf') {
        const pdfParser = new PdfParser();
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
        mimeType === 'application/msword' ||
        mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ) {
        const { value } = await mammoth.extractRawText({ buffer });
        text = value;
      } else {
        throw new Error(`Unsupported file type: ${mimeType}`);
      }
    } catch (e) {
      console.error('Error parsing document', e);
      throw new Error('Failed to parse the document. It may be corrupted or in an unsupported format.');
    }

    if (!text.trim()) {
      throw new Error('The document appears to be empty or could not be read.');
    }

    // 2. Split text into chunks
    const textSplitter = new RecursiveCharacterTextSplitter({
      chunkSize: 10000,
      chunkOverlap: 1000,
    });
    const chunks = await textSplitter.createDocuments([text]);

    // 3. (Map) Generate a summary for each chunk concurrently
    const chunkSummaries = await Promise.all(
      chunks.map(async (chunk) => {
        const { output } = await summarizeChunkPrompt({ chunk: chunk.pageContent });
        return output?.summary ?? '';
      })
    );

    // 4. (Reduce) Generate the final summary from the chunk summaries
    const combinedSummaries = chunkSummaries.join('\n\n---\n\n');
    const {output} = await finalSummarizePrompt({summaries: combinedSummaries});
    return output!;
  }
);
