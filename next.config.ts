import path from 'path';
import type {NextConfig} from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  turbopack: {},
  serverExternalPackages: [
    'pdf2json',
    'mammoth',
    'langchain',
    '@langchain/core',
    'langsmith',
    '@huggingface/transformers',
    'onnxruntime-node',
  ],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'placehold.co',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'picsum.photos',
        port: '',
        pathname: '/**',
      },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  webpack(config, { nextRuntime }) {
    if (nextRuntime === 'edge') {
      const target = path.resolve(process.cwd(), 'src/lib/jobs/startup-recovery');
      config.resolve.alias = {
        ...config.resolve.alias,
        [target]: false,
        [`${target}.ts`]: false,
        '@/lib/jobs/startup-recovery': false,
      };
    }
    return config;
  },
};

export default nextConfig;
