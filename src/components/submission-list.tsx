"use client";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { FormSchema } from "@/lib/schema";
import { AnimatePresence, motion } from "framer-motion";

interface SubmissionListProps {
  submissions: FormSchema[];
}

export function SubmissionList({ submissions }: SubmissionListProps) {
  if (submissions.length === 0) {
    return (
      <Card className="mt-10 w-full shadow-lg">
        <CardHeader className="text-center">
          <CardTitle>Submissions</CardTitle>
          <CardDescription>
            Submitted data will appear here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-center text-muted-foreground py-8">
            No data yet. Please fill out the form above.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="mt-10 w-full shadow-lg">
      <CardHeader>
        <CardTitle>Recent Submissions</CardTitle>
        <CardDescription>Here is the data you've submitted.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Email</TableHead>
                <TableHead className="text-center">Age</TableHead>
                <TableHead>Favorite Color</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <AnimatePresence initial={false}>
                {submissions.map((submission, index) => (
                  <motion.tr
                    key={`${submission.email}-${index}`}
                    className="overflow-hidden"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.4, ease: "easeInOut" }}
                  >
                      <TableCell className="font-medium">{submission.name}</TableCell>
                      <TableCell>{submission.email}</TableCell>
                      <TableCell className="text-center">{submission.age}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                           <div className="h-3 w-3 rounded-full" style={{ backgroundColor: submission.color }}/>
                           <span className="capitalize">{submission.color}</span>
                        </div>
                      </TableCell>
                  </motion.tr>
                ))}
              </AnimatePresence>
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
