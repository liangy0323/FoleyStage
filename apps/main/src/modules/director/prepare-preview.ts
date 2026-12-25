/** Only expose complete business records, never reasoning or raw JSON. */
export function createLinePreview(
  index?: ReadonlyMap<string, { body: string; speakerName: string }> | null,
  previewBody?: (raw: unknown) => string | undefined
): (delta: string) => { speaker: string; excerpt: string; count: number } | undefined {
  let input = '',
    cursor = 0,
    start = -1,
    depth = 0,
    quoted = false,
    escape = false,
    inside = false,
    done = false;
  const seen = new Set<string>();
  let last: { speaker: string; excerpt: string; count: number } | undefined;
  return (delta: string) => {
    if (done) return last;
    input += delta;
    if (!inside) {
      const match = /"lines"\s*:\s*\[/u.exec(input);
      if (!match) {
        input = input.slice(-64);
        return last;
      }
      inside = true;
      cursor = match.index + match[0].length;
    }
    for (; cursor < input.length; cursor++) {
      const ch = input[cursor];
      if (quoted) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') quoted = true;
      else if (ch === '{' && depth++ === 0) start = cursor;
      else if (ch === '}' && --depth === 0 && start >= 0) {
        try {
          const line = JSON.parse(input.slice(start, cursor + 1));
          if (previewBody) line.body = previewBody(line);
          if (!line.body && index?.has(line.id)) Object.assign(line, index.get(line.id));
          if (
            typeof line.id !== 'string' ||
            !line.id.trim() ||
            seen.has(line.id) ||
            typeof line.body !== 'string' ||
            !line.body.trim()
          )
            continue;
          seen.add(line.id);
          const speaker =
            line.speakerType === 'narrator'
              ? '旁白'
              : !line.ambiguous && typeof line.speakerName === 'string'
                ? line.speakerName.trim().slice(0, 16)
                : '待确认';
          last = {
            speaker,
            excerpt: [...line.body.trim().replace(/\s+/gu, ' ')].slice(0, 56).join(''),
            count: seen.size,
          };
        } catch {
          /* Full schema validation follows when the stream ends. */
        }
      } else if (ch === ']' && !depth) {
        done = true;
        break;
      }
    }
    if (depth === 0) {
      input = '';
      cursor = 0;
    }
    return last;
  };
}
