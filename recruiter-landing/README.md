# LegalAssist — Static Recruiter Landing Page

An independent, zero-build static gateway for **LegalAssist** that loads immediately while the Render Free-tier Next.js service wakes up, polls `/api/wake` with exponential backoff, and automatically redirects once ready.

## Render Static Site Configuration

Create a second service on Render with these exact settings:

- **Service Type:** `Static Site`
- **Name:** `legalassist-recruiter`
- **Repository:** `Praharsh724/legalcasesummarizer`
- **Branch:** `main`
- **Root Directory:** `recruiter-landing`
- **Build Command:** *(leave empty)*
- **Publish Directory:** `.`

## Local Preview

Serve the folder locally with any static file server:

```powershell
npx serve recruiter-landing -l 4173
```

Open `http://localhost:4173`.
