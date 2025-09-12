/**
 * v0 by Vercel.
 * @see https://v0.dev/t/3V5b7zYj7gS
 * Documentation: https://v0.dev/docs#integrating-generated-code-into-your-nextjs-app
 */
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { LayoutGrid, FileText, Upload, Search, User } from "lucide-react"

export function Dashboard() {
  return (
    <div className="flex flex-col min-h-screen bg-background">
      <header className="flex items-center justify-between h-16 px-6 border-b">
        <div className="flex items-center gap-3">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-6 w-6 text-primary"
          >
            <path d="M12 22V12" />
            <path d="M12 12H2.5" />
            <path d="M12 12H21.5" />
            <path d="M4.5 12L7 17" />
            <path d="M19.5 12L17 17" />
            <path d="M12 2L4 6" />
            <path d="M12 2L20 6" />
          </svg>
          <h1 className="text-xl font-semibold">LegalAssist</h1>
        </div>
        <div className="flex items-center gap-4">
          <Button variant="default">
            <LayoutGrid className="w-4 h-4 mr-2" />
            Dashboard
          </Button>
          <Button variant="ghost">
            <User className="w-4 h-4 mr-2" />
            Profile
          </Button>
        </div>
      </header>
      <main className="flex-1 p-6">
        <div className="max-w-4xl mx-auto">
          <div className="mb-8">
            <h2 className="text-3xl font-bold">Dashboard</h2>
            <p className="text-muted-foreground">Manage your legal cases and documents</p>
          </div>
          <div className="relative mb-8">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
            <Input
              type="search"
              placeholder="Search cases by name, court, or year..."
              className="pl-10 w-full"
            />
          </div>
          <div className="text-center py-16 border rounded-lg border-dashed">
            <div className="inline-flex items-center justify-center bg-secondary rounded-full p-4 mb-4">
                <FileText className="w-10 h-10 text-muted-foreground" />
            </div>
            <h3 className="text-xl font-semibold mb-2">No cases yet</h3>
            <p className="text-muted-foreground mb-6">Upload your first legal case document to get started</p>
            <Button asChild>
              <label htmlFor="file-upload" className="cursor-pointer">
                <Upload className="w-4 h-4 mr-2" />
                Upload Case
              </label>
            </Button>
            <input id="file-upload" type="file" className="hidden" accept=".pdf,.doc,.docx,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document" />
          </div>
        </div>
      </main>
    </div>
  )
}
