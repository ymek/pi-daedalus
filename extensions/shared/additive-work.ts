export const BACKGROUND_NOTICE = /^(?:Background task completed:|\[ASYNC\b|Workflow completed with\b)/;

const EXPLICIT_STOP_INSTRUCTION = /^\s*(?:(?:stop|cancel|pause|abort|abandon)(?:\s*[.!]?\s*$|\s+(?:the\s+)?(?:(?:current|active|existing|previous|first)\s+)?(?:task|work|goal|job)\b)|replace\s+(?:the\s+)?(?:(?:current|active|existing|previous)\s+)?(?:task|work|goal|job)\s+with\b)/i;

// Persisting every conversational message as new work caused status questions,
// corrections, and frustration to reset approved plans. Additive work now needs
// explicit language; all other input still reaches the active model turn normally.
const EXPLICIT_ADDITIVE_INSTRUCTION = /^\s*(?:also\b|additionally\b|add\s+(?:this|a|the|another|new)\b|after\s+(?:that|this)\b|then\s+(?:also\s+)?\b|new\s+task\b|queue\s+(?:this|a|the)\b)/i;

export function isExplicitStopInstruction(text: string): boolean {
  return EXPLICIT_STOP_INSTRUCTION.test(text);
}

export function additiveWorkInstruction(
  source: string,
  text: string,
  isControlInput = false,
): boolean {
  if (
    source === "extension" ||
    isControlInput ||
    BACKGROUND_NOTICE.test(text.trimStart())
  )
    return false;
  return (
    isExplicitStopInstruction(text) ||
    EXPLICIT_ADDITIVE_INSTRUCTION.test(text)
  );
}
