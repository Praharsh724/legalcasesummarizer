import type { NormalizedPageResult } from "@/lib/documents/normalizer";

export type CandidateConfidence = "HIGH" | "MEDIUM" | "LOW";

export interface CandidateField<T = string> {
  value: T;
  confidence: CandidateConfidence;
  verified: false;
}

export interface DetectedHeading {
  heading: string;
  pageNumber: number;
  level: 1 | 2;
}

export interface LegalStructureCandidates {
  courtName: CandidateField | null;
  caseTitle: CandidateField | null;
  caseNumber: CandidateField | null;
  caseType: CandidateField | null;
  judgmentDate: CandidateField | null;
  judges: CandidateField<string[]> | null;
  petitioner: CandidateField | null;
  respondent: CandidateField | null;
  headings: DetectedHeading[];
  numberedParagraphCount: number;
  statutoryReferences: string[];
  precedentCitations: string[];
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));
}

function matchFirst(
  text: string,
  patterns: Array<{ regex: RegExp; confidence: CandidateConfidence }>
): CandidateField | null {
  for (const { regex, confidence } of patterns) {
    const match = text.match(regex);
    if (match?.[1]?.trim()) {
      return {
        value: match[1].trim().replace(/\s+/g, " "),
        confidence,
        verified: false,
      };
    }
  }
  return null;
}

/**
 * Deterministically detects candidate legal metadata, headings, statutory
 * references, and precedent citations without calling an LLM.
 */
export function detectLegalStructure(
  fullNormalizedText: string,
  pages: NormalizedPageResult[]
): LegalStructureCandidates {
  const headerSlice = fullNormalizedText.slice(0, 4000);

  const courtName = matchFirst(headerSlice, [
    {
      regex: /^(IN THE (?:SUPREME|HIGH|DISTRICT|SESSIONS|APPELLATE) COURT[^\n]{0,120})/im,
      confidence: "HIGH",
    },
    {
      regex: /^(UNITED STATES (?:SUPREME|DISTRICT|COURT OF APPEALS)[^\n]{0,120})/im,
      confidence: "HIGH",
    },
    {
      regex: /^((?:SUPREME|HIGH|DISTRICT) COURT OF [^\n]{2,100})/im,
      confidence: "MEDIUM",
    },
  ]);

  const caseNumber = matchFirst(headerSlice, [
    {
      regex: /\b((?:Civil|Criminal)\s+Appeal\s+No\.?\s*[A-Z0-9\-\/(). ]{2,40})/i,
      confidence: "HIGH",
    },
    {
      regex: /\b((?:Writ Petition|Special Leave Petition|SLP)\s*(?:\([A-Z]+\))?\s*No\.?\s*[A-Z0-9\-\/(). ]{2,40})/i,
      confidence: "HIGH",
    },
    {
      regex: /\b(Case\s+No\.?\s*[:#]?\s*[A-Z0-9\-\/(). ]{2,40})/i,
      confidence: "MEDIUM",
    },
  ]);

  const caseType = matchFirst(headerSlice, [
    {
      regex: /\b(Civil Appeal|Criminal Appeal|Writ Petition|Special Leave Petition|Civil Suit|Criminal Revision)\b/i,
      confidence: "MEDIUM",
    },
  ]);

  const caseTitle = matchFirst(headerSlice, [
    {
      regex: /^([A-Z][A-Za-z0-9.,&'() \-]{2,80}\s+(?:v\.|vs\.|versus)\s+[A-Z][A-Za-z0-9.,&'() \-]{2,80})$/m,
      confidence: "HIGH",
    },
  ]);

  const judgmentDate = matchFirst(fullNormalizedText.slice(0, 6000), [
    {
      regex: /(?:Judgment\s+(?:dated|pronounced\s+on|decided\s+on)|Decided\s+on|Dated)\s*[:\-]?\s*([A-Za-z0-9,.\-\/ ]{6,40})/i,
      confidence: "HIGH",
    },
  ]);

  const petitioner = matchFirst(headerSlice, [
    {
      regex: /^([^\n]{2,100}?)\s*(?:\.\.\.|…)?\s*(?:Petitioner|Appellant|Plaintiff)s?\b/im,
      confidence: "MEDIUM",
    },
  ]);

  const respondent = matchFirst(headerSlice, [
    {
      regex: /^([^\n]{2,100}?)\s*(?:\.\.\.|…)?\s*(?:Respondent|Defendant|Opposite Party)s?\b/im,
      confidence: "MEDIUM",
    },
  ]);

  const judgeMatches = Array.from(
    headerSlice.matchAll(
      /(?:Hon'ble\s+(?:Mr\.|Ms\.|Mrs\.)?\s*Justice\s+[A-Z][A-Za-z. ]{2,50}|CORAM\s*:\s*([^\n]+))/gi
    )
  ).map((m) => (m[1] ?? m[0]).trim());
  const judges: CandidateField<string[]> | null =
    judgeMatches.length > 0
      ? {
          value: uniqueSorted(judgeMatches),
          confidence: "MEDIUM",
          verified: false,
        }
      : null;

  const headings: DetectedHeading[] = [];
  let numberedParagraphCount = 0;

  for (const page of pages) {
    if (!page.normalizedText) continue;
    const lines = page.normalizedText.split("\n");
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (/^(?:\[\d{1,4}\]|\(\d{1,4}\)|\d{1,4}\.)\s+\S+/.test(line)) {
        numberedParagraphCount += 1;
      }

      const isKnownLegalHeading =
        /^(?:FACTS|BACKGROUND|ISSUES?(?:\s+FOR\s+CONSIDERATION)?|LAW|APPLICABLE\s+LAW|ANALYSIS|DISCUSSION|REASONING|FINDINGS|CONCLUSION|ORDER|HELD|JUDGMENT)$/i.test(
          line.replace(/[:.]+$/, "")
        );
      const isRomanOrAllCapsHeading =
        /^(?:[IVXLC]+\.|[A-Z]\.)\s+[A-Z][A-Za-z0-9 ,\-]{3,60}$/.test(line) ||
        (/^[A-Z][A-Z0-9 ,\-:]{4,60}$/.test(line) &&
          line.split(/\s+/).length <= 8 &&
          !/^(?:IN THE|VERSUS|V\.|VS\.)$/.test(line));

      if (isKnownLegalHeading || isRomanOrAllCapsHeading) {
        headings.push({
          heading: line.replace(/[:]+$/, ""),
          pageNumber: page.pageNumber,
          level: isKnownLegalHeading ? 1 : 2,
        });
      }
    }
  }

  const statutoryMatches = Array.from(
    fullNormalizedText.matchAll(
      /\b(?:Section|Sec\.|Article|Art\.|Rule|Order)\s+\d+[A-Za-z0-9()\-]*(?:\s+of\s+(?:the\s+)?[A-Z][A-Za-z0-9 ,\-]{3,60}(?:\s+Act,?\s*\d{4})?)?|\b\d+\s+U\.S\.C\.?\s*§?\s*\d+[A-Za-z0-9\-]*/g
    )
  ).map((m) => m[0]);

  const precedentMatches = Array.from(
    fullNormalizedText.matchAll(
      /\b[A-Z][A-Za-z0-9.&'()\- ]{1,50}\s+(?:v\.|vs\.)\s+[A-Z][A-Za-z0-9.&'()\- ]{1,50}(?:,\s*(?:\(\d{4}\)\s*\d+\s*SCC\s*\d+|AIR\s+\d{4}\s+[A-Z]+\s+\d+|\d+\s+U\.S\.\s+\d+|\d+\s+F\.\d+d\s+\d+))?/g
    )
  ).map((m) => m[0]);

  return {
    courtName,
    caseTitle,
    caseNumber,
    caseType,
    judgmentDate,
    judges,
    petitioner,
    respondent,
    headings,
    numberedParagraphCount,
    statutoryReferences: uniqueSorted(statutoryMatches).slice(0, 100),
    precedentCitations: uniqueSorted(precedentMatches).slice(0, 100),
  };
}
