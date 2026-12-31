'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Eye, EyeOff, Loader2 } from 'lucide-react';
import { AuthEditorialShell } from '@/components/auth-editorial-shell';
import { GoogleAuthButton } from '@/components/google-auth-button';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';

export default function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const router = useRouter();
  const { toast } = useToast();

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMessage(null);

    try {
      const supabase = createSupabaseBrowserClient();
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        throw error;
      }

      router.push('/');
      router.refresh();
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'An unexpected error occurred.';
      setErrorMessage(message);
      toast({
        title: 'Login Failed',
        description: message,
        variant: 'destructive',
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthEditorialShell>
      <div className="space-y-6">
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#686B70]">
            Counsel Sign In
          </p>
          <h2 className="font-serif text-3xl font-medium text-[#111111]">
            Welcome back
          </h2>
          <p className="text-sm text-[#686B70]">
            Sign in to access your uploaded judgments, FILAC briefs, and case Q&amp;A.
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

        <form onSubmit={handleLogin} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email" className="text-xs font-medium text-[#111111]">
              Email Address
            </Label>
            <Input
              id="email"
              type="email"
              placeholder="counsel@firm.com"
              className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] focus-visible:ring-[#C5AD83]"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              disabled={isLoading}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="password" className="text-xs font-medium text-[#111111]">
                Password
              </Label>
              <Link
                href="/forgot-password"
                className="text-xs text-[#5C4B2C] hover:underline"
              >
                Forgot password?
              </Link>
            </div>
            <div className="relative">
              <Input
                id="password"
                type={showPassword ? 'text' : 'password'}
                className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] pr-10 focus-visible:ring-[#C5AD83]"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                disabled={isLoading}
              />
              <button
                type="button"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[#686B70] hover:text-[#111111]"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <Button
            type="submit"
            className="w-full h-11 bg-[#087C72] text-white hover:bg-[#075B55] rounded-[14px]"
            disabled={isLoading}
          >
            {isLoading ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                Signing in...
              </>
            ) : (
              'Sign In'
            )}
          </Button>
        </form>

        <div className="relative flex items-center py-1">
          <div className="flex-grow border-t border-[#E5E7E2]" />
          <span className="mx-3 shrink text-[11px] uppercase tracking-wider text-[#6B7280]">
            or
          </span>
          <div className="flex-grow border-t border-[#E5E7E2]" />
        </div>

        <GoogleAuthButton
          label="Sign in with Google"
          disabled={isLoading}
          onError={(msg) => {
            setErrorMessage(msg);
            toast({
              title: 'Google Sign-In Failed',
              description: msg,
              variant: 'destructive',
            });
          }}
        />

        <div className="pt-4 border-t border-[#E4E2DB] text-center">
          <p className="text-xs text-[#686B70]">
            New to LegalAssist?{' '}
            <Link
              href="/signup"
              className="font-medium text-[#111111] underline underline-offset-4 hover:text-[#5C4B2C]"
            >
              Create an account
            </Link>
          </p>
        </div>
      </div>
    </AuthEditorialShell>
  );
}
