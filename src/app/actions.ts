"use server";

import { formSchema, type FormSchema } from '@/lib/schema';

export async function submitForm(data: FormSchema) {
  const parsed = formSchema.safeParse(data);

  if (!parsed.success) {
    return { success: false, errors: parsed.error.flatten().fieldErrors };
  }

  // In a real application, you would save this data to a database like Firestore.
  console.log('New submission received on the server:', parsed.data);

  return { success: true, data: parsed.data };
}
