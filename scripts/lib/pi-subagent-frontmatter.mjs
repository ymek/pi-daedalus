// Mirrors the flat/block scalar behavior used by pi-subagents 0.55.x.
// Keep this dependency-free so validation also runs from an npm-packed package.
function foldBlock(block) {
  let folded = "";
  let hasContent = false;
  let previousIndented = false;
  let blankLines = 0;
  for (const line of block.split("\n")) {
    const current = line.trimEnd();
    if (!current.trim()) {
      if (hasContent) blankLines += 1;
      continue;
    }
    const indented = current.length > current.trimStart().length;
    if (hasContent) {
      if (blankLines > 0)
        folded += "\n".repeat(
          blankLines + (previousIndented || indented ? 1 : 0),
        );
      else folded += previousIndented || indented ? "\n" : " ";
    }
    folded += current;
    hasContent = true;
    previousIndented = indented;
    blankLines = 0;
  }
  return folded.trim();
}

function stripCommonIndent(lines) {
  const populated = lines.filter((line) => line.trim());
  const width = populated.length
    ? Math.min(...populated.map((line) => line.search(/\S/)))
    : 0;
  return lines
    .map((line) => line.slice(Math.max(0, width)))
    .join("\n")
    .replace(/^\n/, "");
}

export function parseFrontmatter(content) {
  const frontmatter = {};
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---")) return { frontmatter, body: normalized };
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex < 0) return { frontmatter, body: normalized };

  const lines = normalized.slice(4, endIndex).split("\n");
  let currentKey = null;
  let block = null;
  let keyIndent = 0;
  let folded = false;
  let literal = false;

  const flush = () => {
    if (currentKey === null || block === null) return;
    const stripped = stripCommonIndent(block);
    frontmatter[currentKey] = folded ? foldBlock(stripped) : stripped;
    currentKey = null;
    block = null;
    keyIndent = 0;
    folded = false;
    literal = false;
  };

  for (const line of lines) {
    const indent = line.search(/\S|$/);
    const trimmed = line.trim();
    if (
      currentKey !== null &&
      block !== null &&
      (indent > keyIndent || ((folded || literal) && !trimmed))
    ) {
      block.push(line);
      continue;
    }
    flush();
    const match = line.match(/^([\w-]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const raw = match[2].trim();
    const quoted =
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"));
    const value = quoted ? raw.slice(1, -1) : raw;
    folded = !quoted && (raw === ">" || raw === ">-");
    literal = !quoted && (raw === "|" || raw === "|-");
    if (!value || folded || literal) {
      currentKey = key;
      block = [];
      keyIndent = indent;
    } else {
      frontmatter[key] = value;
      folded = false;
      literal = false;
    }
  }
  flush();
  return { frontmatter, body: normalized.slice(endIndex + 4).trim() };
}

export function parseFrontmatterList(raw) {
  if (raw === undefined) return undefined;
  return raw
    .split("\n")
    .flatMap((line) => {
      const value = line.trim();
      const item = value.match(/^-\s+(.+)$/)?.[1] ?? value;
      return item.split(",");
    })
    .map((value) => value.trim())
    .filter(Boolean);
}
