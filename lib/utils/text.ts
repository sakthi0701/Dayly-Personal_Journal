/**
 * Strips HTML tags from a string and collapses whitespace.
 * Used to convert Tiptap HTML content into clean plain text
 * before generating embeddings or sending to AI models.
 *
 * Block ends (paragraphs, headings, list items, line breaks) become line breaks, so a filled
 * journal template reads "Why the gap:" then the answer on the next line instead of one run-on
 * line. Jarvis, Mem0 and the voice call (yesterday's "Plan for tomorrow:" line) read it that way;
 * don't collapse line breaks back into spaces.
 */
export function stripHtml(html: string): string {
    return html
        .replace(/<br\s*\/?>/gi, '\n')                              // Line breaks
        .replace(/<\/(p|h[1-6]|li|div|blockquote|pre)>/gi, '\n')    // Block ends -> new line
        .replace(/<[^>]*>/g, ' ')   // Replace tags with space
        .replace(/&nbsp;/g, ' ')    // Handle HTML entities
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/[^\S\n]+/g, ' ')  // Collapse spaces/tabs (and stray \r), keep line breaks
        .replace(/ *\n\s*/g, '\n')  // Trim around line breaks and drop empty lines
        .trim();
}
