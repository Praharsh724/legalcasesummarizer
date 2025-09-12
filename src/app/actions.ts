"use server";

import { formSchema, type FormSchema } from '@/lib/schema';
import { db } from '@/lib/firebase';
import { collection, addDoc, serverTimestamp } from "firebase/firestore";
import { revalidatePath } from 'next/cache';

export async function submitForm(data: FormSchema) {
  const parsed = formSchema.safeParse(data);

  if (!parsed.success) {
    return { success: false, errors: parsed.error.flatten().fieldErrors };
  }

  try {
    await addDoc(collection(db, "submissions"), {
      ...parsed.data,
      createdAt: serverTimestamp(),
    });

    revalidatePath('/');
    return { success: true, data: parsed.data };

  } catch (error) {
    console.error("Error adding document: ", error);
    return { success: false, errors: { _form: ["Something went wrong on the server."] } };
  }
}
