import { FormFlowForm } from '@/components/formflow-form';
import { SubmissionList } from '@/components/submission-list';
import type { FormSchema } from '@/lib/schema';
import { FileText } from 'lucide-react';
import { db } from '@/lib/firebase';
import { collection, getDocs, orderBy, query } from "firebase/firestore";

async function getSubmissions() {
  const submissionsCol = query(collection(db, "submissions"), orderBy("createdAt", "desc"));
  const submissionSnapshot = await getDocs(submissionsCol);
  const submissionList = submissionSnapshot.docs.map(doc => {
    const data = doc.data();
    return {
      id: doc.id,
      name: data.name,
      email: data.email,
      age: data.age,
      color: data.color,
    };
  }) as (FormSchema & { id: string })[];
  return submissionList;
}

export default async function Home() {
  const submissions = await getSubmissions();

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

        <FormFlowForm />
        
        <SubmissionList submissions={submissions} />
      </main>
    </div>
  );
}
