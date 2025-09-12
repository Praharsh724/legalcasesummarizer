import { z } from 'zod';

export const formSchema = z.object({
  name: z.string().min(2, { message: 'Name must be at least 2 characters.' }).trim(),
  email: z.string().email({ message: 'Please enter a valid email.' }),
  age: z.coerce
    .number({ invalid_type_error: 'Please enter a valid age.'})
    .int()
    .positive()
    .min(18, { message: 'You must be at least 18 years old.' }),
  color: z.enum(['red', 'green', 'blue', 'yellow', 'purple'], {
    required_error: 'You need to select a favorite color.',
  }),
});

export type FormSchema = z.infer<typeof formSchema>;
