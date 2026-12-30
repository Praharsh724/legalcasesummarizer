/**
 * Legal-aware token estimator compatible with Gemini SentencePiece tokenization.
 * Accounts for words, legal citation punctuation, and numeric/section tokens
 * rather than relying solely on raw character length division.
 */
export function countLegalTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  // Split on whitespace and count word + punctuation/numeric subword overhead
  const words = trimmed.split(/\s+/);
  let tokens = 0;

  for (const word of words) {
    if (word.length <= 4) {
      tokens += 1;
    } else {
      // Average ~4.2 chars per subword token for longer legal/Latin terms
      tokens += Math.ceil(word.length / 4.2);
    }
    // Punctuation clusters (citations like (2020), §, v., Art.) add sub-tokens
    const punctMatches = word.match(/[()[\]{}.,;:§/\\\-]+/g);
    if (punctMatches && punctMatches.length > 0) {
      tokens += Math.min(2, punctMatches.length);
    }
  }

  return Math.max(1, tokens);
}
