import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Root, RootContent } from 'mdast';
import type { CitationSource } from './types';

export const CITATION_TITLE_PREFIX = 'Source: ';
const citationTag = /<\/?citation\b[^>]*>/gi;

export function formatCitations({ text, sources, isStreaming = false }: { text: string; sources: CitationSource[]; isStreaming?: boolean }) {
  const tailStart = isStreaming ? text.lastIndexOf('<') : -1;
  const tail = tailStart < 0 ? '' : text.slice(tailStart).toLowerCase();
  const hasPartialTag = tail.length > 1 && ('<citation'.startsWith(tail) || '</citation'.startsWith(tail) || /^<\/?citation\b[^>]*$/.test(tail));
  if (!hasPartialTag && !/<\/?citation\b/i.test(text)) return text;
  const stack: CitationSource[][] = [];
  const references: string[] = [];
  const replacements: { start: number; end: number; value: string }[] = [];
  visit(fromMarkdown(text));
  return replacements.reverse().reduce((value, replacement) => value.slice(0, replacement.start) + replacement.value + value.slice(replacement.end), text);

  function visit(node: Root | RootContent) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === 'html' && start !== undefined && end !== undefined) {
      const value = node.value.replace(citationTag, tag => {
        if (tag.startsWith('</')) return (stack.pop() ?? []).map(source => {
          let index = references.indexOf(source.id);
          if (index < 0) { index = references.length; references.push(source.id); }
          const url = new URL(source.url);
          const href = (mapsCitationHref(url, source.title) ?? source.url).replace(/[<>\s()]/g, character => encodeURIComponent(character));
          const title = (CITATION_TITLE_PREFIX + (source.title || url.hostname)).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
          return ` [${index + 1}](<${href}> "${title}")`;
        }).join('');
        const refs = tag.match(/\brefs\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const ids = new Set((refs?.[1] ?? refs?.[2] ?? '').split(/[\s,]+/).filter(Boolean));
        stack.push(sources.filter(source => ids.has(source.id) && isWebSource(source.url)));
        return '';
      });
      if (value !== node.value) replacements.push({ start, end, value });
    } else if (hasPartialTag && node.type === 'text' && node.position?.end.offset === text.length && tailStart >= (node.position.start.offset ?? 0)) {
      replacements.push({ start: tailStart, end: text.length, value: '' });
    }
    if ('children' in node) node.children.forEach(visit);
  }
}

function isWebSource(value: string) {
  try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:'; }
  catch { return false; }
}

function mapsCitationHref(url: URL, title?: string) {
  const mapsHost = url.hostname === 'maps.google.com';
  const mapsPath = /^\/maps(?:\/(?:place|search))?\/?$/.test(url.pathname);
  if (!mapsHost && url.hostname !== 'www.google.com' && url.hostname !== 'google.com') return;
  if (!mapsPath && !(mapsHost && url.pathname === '/')) return;

  const query = title?.trim();
  const legacyQuery = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
  const placeId = /^place_id:([\w-]+)$/i.exec(legacyQuery)?.[1];
  if (!query || !placeId || url.searchParams.has('query_place_id')) return;

  // The iOS Maps app can treat the legacy place ID as literal search text.
  const search = new URLSearchParams({ api: '1', query, query_place_id: placeId });
  return `https://www.google.com/maps/search/?${search}`;
}
