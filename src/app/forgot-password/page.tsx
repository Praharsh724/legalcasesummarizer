'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, CheckCircle2, Loader2 } from 'lucide-react';
import { AuthEditorialShell } from '@/components/auth-editorial-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMessage(null);

    try {
      const supabase = createSupabaseBrowserClient();
      const redirectTo =
        typeof window !== 'undefined'
          ? `${window.location.origin}/login`
          : undefined;
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo,
      });
      if (error) {
        throw error;
      }
      setSent(true);
    } catch (error: unknown) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Could not send password recovery email.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthEditorialShell>
      <div className="space-y-6">
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#686B70]">
            Account Recovery
          </p>
          <h2 className="font-serif text-3xl font-medium text-[#111111]">
            Reset your password
          </h2>
          <p className="text-sm text-[#686B70]">
            Enter the email address associated with your LegalAssist account.
          </p>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-lg border border-rose-700/25 bg-rose-700/10 px-3.5 py-2.5 text-xs text-rose-900"
          >
            {errorMessage}
          </div>
        )}

        {sent ? (
          <div className="rounded-xl border border-emerald-700/25 bg-emerald-700/10 p-4 space-y-2 text-xs text-emerald-950">
            <div className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-4 w-4 text-emerald-700" aria-hidden="true" />
              <span>Recovery link sent</span>
            </div>
            <p className="leading-relaxed">
              If an account exists for <span className="font-medium">{email}</span>,
              you will receive a password reset link shortly.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="recovery-email" className="text-xs font-medium text-[#111111]">
                Email Address
              </Label>
              <Input
                id="recovery-email"
                type="email"
                placeholder="counsel@firm.com"
                className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] focus-visible:ring-[#C5AD83]"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={isLoading}
              />
            </div>

            <Button
              type="submit"
              className="w-full h-11 bg-[#111111] text-[#F6F5EF] hover:bg-[#1C1C1C]"
              disabled={isLoading}
            >
              {isLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                  Sending recovery link...
                </>
              ) : (
                'Send Recovery Link'
              )}
            </Button>
          </form>
        )}

        <div className="pt-4 border-t border-[#E4E2DB] text-center">
          <Link
            href="/login"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#111111] hover:text-[#5C4B2C]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Return to Sign In
          </Link>
        </div>
      </div>
    </AuthEditorialShell>
  );
}
