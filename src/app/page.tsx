'use client';

import React from "react";
import { Dashboard } from "@/components/dashboard";
import { LandingPage } from "@/components/landing-page";
import { useAuth } from "@/contexts/auth-context";

export default function Home() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F6F5EF] flex items-center justify-center">
        <div className="text-center space-y-2">
          <p className="font-serif text-xl text-[#111111]">LegalAssist</p>
          <p className="text-xs uppercase tracking-[0.2em] text-[#686B70]">
            Preparing workspace...
          </p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <LandingPage />;
  }

  return <Dashboard />;
}
