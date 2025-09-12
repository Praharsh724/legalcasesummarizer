"use client";

import { useState } from 'react';
import { FormFlowForm } from '@/components/formflow-form';
import { SubmissionList } from '@/components/submission-list';
import type { FormSchema } from '@/lib/schema';
import { FileText } from 'lucide-react';

export default function Home() {
  const [submissions, setSubmissions] = useState<FormSchema[]>([]);

  const handleNewSubmission = (data: FormSchema) => {
    setSubmissions(prevSubmissions => [data, ...prevSubmissions]);
  };

  return (
    <div className="flex flex-col items-center justify-center min-h-screen w-full p-4">
      <main className="w-full max-w-2xl py-8">
        <header className="mb-10 text-center">
            <div className="inline-flex items-center justify-center bg-primary text-primary-foreground p-3 rounded-full mb-4">
              <FileText className="h-8 w-8" />
            </div>
            <h1 className="font-headline text-4xl font-bold tracking-tight text-primary sm:text-5xl">
              FormFlow
            </h1>
            <p className="mt-3 text-lg text-muted-foreground max-w-md mx-auto">
              A simple and elegant way to capture and view data on a single page.
            </p>
        </header>

        <FormFlowForm onSubmission={handleNewSubmission} />
        
        <SubmissionList submissions={submissions} />
      </main>
    </div>
  );
}
