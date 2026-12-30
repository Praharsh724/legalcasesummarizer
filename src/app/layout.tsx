import type { Metadata } from 'next';
import './globals.css';
import { Toaster } from '@/components/ui/toaster';
import { AuthProvider } from '@/contexts/auth-context';

export const metadata: Metadata = {
  title: 'LegalAssist — AI-Powered Legal Intelligence & FILAC Platform',
  description:
    'Transform complex legal judgments into structured FILAC analysis and evidence-grounded case research.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className="font-sans antialiased min-h-screen bg-background text-foreground"
        style={
          {
            '--font-sans': '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            '--font-serif': '"Playfair Display", "Cormorant Garamond", Georgia, "Times New Roman", serif',
          } as React.CSSProperties
        }
        suppressHydrationWarning
      >
        <AuthProvider>
          {children}
          <Toaster />
        </AuthProvider>
      </body>
    </html>
  );
}
