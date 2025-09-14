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

const ai = genkit({
  plugins: [googleAI()],
  model: 'googleai/gemini-2.5-flash',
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

// Prompt to summarize a single chunk
const refinePrompt = ai.definePrompt({
  name: 'refinePrompt',
  model: 'googleai/gemini-2.5-flash',
  input: {
    schema: z.object({
      text: z.string(),
    }),
  },
  output: {
    schema: z.object({
      summary: z.string(),
    }),
  },
  prompt: `You are a legal assistant. The following is a chunk of text from a legal document. Please provide a concise summary of this chunk.
---
{{{text}}}
---
Concise Summary:
`,
});

// Prompt to combine summaries into a final summary
const finalSummarizePrompt = ai.definePrompt({
  name: 'summarizeDocumentFinalPrompt',
  model: 'googleai/gemini-2.5-flash',
  input: {
    schema: z.object({
      summaries: z.string(),
    }),
  },
  output: {schema: SummarizeDocumentOutputSchema},
  prompt: `You are a legal assistant. You have been provided with a series of summaries from a legal document. Your task is to synthesize these summaries into a single, comprehensive summary.

Based *only* on the summaries provided, structure your response with the following sections:
- Facts: The relevant facts of the case.
- Issues: The legal questions addressed.
- Law: The laws and rules applied.
- Analysis: The reasoning and analysis.
- Conclusion: The final decision or outcome.
- Proofs: The specific evidence and citations mentioned in the summaries.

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
  async ({documentDataUri}) => {
    // 1. Parse document content
    const {buffer, mimeType} = dataUriToBuffer(documentDataUri);
    let text: string;
    if (mimeType.includes('pdf')) {
      try {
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
      } catch (error) {
        console.error('Failed to parse PDF:', error);
        throw new Error(
          'Failed to parse the PDF document. It may be corrupted or in an unsupported format.'
        );
      }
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
      chunkSize: 8000,
      chunkOverlap: 200,
    });
    const chunks = await splitter.splitText(text);

    // 3. (Map) Generate a summary for each chunk
    const chunkSummaries = await Promise.all(
      chunks.map(async chunk => {
        const {output} = await refinePrompt({text: chunk});
        return output?.summary || '';
      })
    );

    // 4. (Reduce) Generate the final summary from the chunk summaries
    const combinedSummaries = chunkSummaries.join('\n\n---\n\n');
    const {output} = await finalSummarizePrompt({summaries: combinedSummaries});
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
