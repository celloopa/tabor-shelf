// A title can be reused across sessions. Keep the work ID and raw URL with the evidence.
export const INDEX_TITLE_LIMIT = 72;
export function indexTitleError(title: string) {
  if ([...title].length > INDEX_TITLE_LIMIT || /^(?:[A-Z][A-Z0-9]{0,15}-[0-9]+\s*[:|–—]|https?:)/.test(title.trim()))
    return "Use a short subject title without a ticket prefix or URL (72 characters maximum).";
  return null;
}
