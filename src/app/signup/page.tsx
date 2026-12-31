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

export default function SignupPage() {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const router = useRouter();
  const { toast } = useToast();

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    if (password !== confirmPassword) {
      const msg = 'Passwords do not match.';
      setErrorMessage(msg);
      toast({
        title: 'Signup Failed',
        description: msg,
        variant: 'destructive',
      });
      return;
    }

    if (!acceptedTerms) {
      const msg = 'Please accept the terms of service to create an account.';
      setErrorMessage(msg);
      return;
    }

    setIsLoading(true);

    try {
      const apiRes = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          fullName: fullName.trim() || undefined,
        }),
      });
      const apiData = (await apiRes.json()) as {
        created?: boolean;
        fallbackToClientSignUp?: boolean;
        error?: string;
      };

      if (!apiRes.ok) {
        throw new Error(apiData.error ?? 'Could not create account.');
      }

      const supabase = createSupabaseBrowserClient();

      if (apiData.created) {
        // Account created with email_confirm: true — sign in immediately
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (signInError) {
          throw signInError;
        }
        router.push('/');
        router.refresh();
        return;
      }

      // Fallback if SUPABASE_SERVICE_ROLE_KEY is not configured
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: fullName.trim()
          ? { data: { full_name: fullName.trim() } }
          : undefined,
      });

      if (error) {
        throw error;
      }

      if (!data.session) {
        const { error: retryLoginErr } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (retryLoginErr) {
          throw new Error(
            'Account created, but automatic sign-in requires disabling "Confirm email" in Supabase Auth or setting SUPABASE_SERVICE_ROLE_KEY.'
          );
        }
      }

      router.push('/');
      router.refresh();
    } catch (error: unknown) {
      const rawMessage =
        error instanceof Error ? error.message : 'An unexpected error occurred.';
      const friendly = rawMessage.toLowerCase().includes('already registered')
        ? 'An account with this email already exists. Please sign in instead.'
        : rawMessage;
      setErrorMessage(friendly);
      toast({
        title: 'Signup Failed',
        description: friendly,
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
            New Workspace
          </p>
          <h2 className="font-serif text-3xl font-medium text-[#111111]">
            Create an account
          </h2>
          <p className="text-sm text-[#686B70]">
            Establish your private LegalAssist workspace for FILAC review and case Q&amp;A.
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

        <form onSubmit={handleSignup} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="full-name" className="text-xs font-medium text-[#111111]">
              Full Name
            </Label>
            <Input
              id="full-name"
              type="text"
              placeholder="A. Sharma, Advocate"
              className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] focus-visible:ring-[#C5AD83]"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              disabled={isLoading}
            />
          </div>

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
            <Label htmlFor="password" className="text-xs font-medium text-[#111111]">
              Password
            </Label>
            <div className="relative">
              <Input
                id="password"
                type={showPassword ? 'text' : 'password'}
                className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] pr-10 focus-visible:ring-[#C5AD83]"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={6}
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

          <div className="space-y-1.5">
            <Label htmlFor="confirm-password" className="text-xs font-medium text-[#111111]">
              Confirm Password
            </Label>
            <Input
              id="confirm-password"
              type={showPassword ? 'text' : 'password'}
              className="bg-[#F6F5EF] border-[#E4E2DB] text-[#111111] focus-visible:ring-[#C5AD83]"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              minLength={6}
              disabled={isLoading}
            />
          </div>

          <label className="flex items-start gap-2 text-xs text-[#686B70] cursor-pointer">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(e) => setAcceptedTerms(e.target.checked)}
              className="mt-0.5 rounded border-[#E4E2DB] accent-[#111111]"
            />
            <span>
              I acknowledge that LegalAssist provides AI-assisted analysis for legal
              review and does not constitute formal legal advice.
            </span>
          </label>

          <Button
            type="submit"
            className="w-full h-11 bg-[#087C72] text-white hover:bg-[#075B55] rounded-[14px]"
            disabled={isLoading}
          >
            {isLoading ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                Creating account...
              </>
            ) : (
              'Create Account'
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
          label="Sign up with Google"
          disabled={isLoading}
          onError={(msg) => {
            setErrorMessage(msg);
            toast({
              title: 'Google Sign-Up Failed',
              description: msg,
              variant: 'destructive',
            });
          }}
        />

        <div className="pt-4 border-t border-[#E4E2DB] text-center">
          <p className="text-xs text-[#686B70]">
            Already have an account?{' '}
            <Link
              href="/login"
              className="font-medium text-[#111111] underline underline-offset-4 hover:text-[#5C4B2C]"
            >
              Sign in
            </Link>
          </p>
        </div>
      </div>
    </AuthEditorialShell>
  );
}
