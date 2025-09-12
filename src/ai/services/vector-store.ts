'use server';
import {Pinecone} from '@pinecone-database/pinecone';

const indexName = 'legal-assistant';
let pineconeClient: Pinecone | null = null;

async function getClient(): Promise<Pinecone> {
  if (pineconeClient) {
    return pineconeClient;
  }
  const key = process.env.PINECONE_API_KEY;
  if (!key) {
    throw new Error('PINECONE_API_KEY is not set in the environment.');
  }
  pineconeClient = new Pinecone({apiKey: key});
  return pineconeClient;
}

export async function pineconeIndex() {
  const client = await getClient();
  const existingIndexes = (await client.listIndexes())?.indexes;

  if (!existingIndexes?.some(index => index.name === indexName)) {
    await client.createIndex({
      name: indexName,
      dimension: 768, // Dimension for text-embedding-004
      metric: 'cosine',
      spec: {
        serverless: {
          cloud: 'gcp',
          region: 'us-central1',
        },
      },
    });
  }

  return client.index(indexName);
}
