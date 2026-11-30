import matter from 'gray-matter';

// Markdown metadata is data, including when it came from a model or an old library.
// gray-matter otherwise evaluates ---js / ---javascript blocks while reading.
const dataOnly = { engines: { javascript: () => { throw new Error('Executable frontmatter is not supported; original file was preserved.'); } } };

export function parseFrontmatter(raw: string): matter.GrayMatterFile<string> {
  // Explicit options also avoid gray-matter's cache of partially failed parses.
  return matter(raw, dataOnly);
}
export function stringifyFrontmatter(content: string, data: Record<string, unknown>): string {
  return matter.stringify(content, data, dataOnly);
}
