import { Fragment, type ReactNode } from "react";
import { t, type Values } from "./core";

/**
 * A translated sentence with elements inside: `<Rich text="Read the <a>guide</a>." tags={…} />`.
 * Tags are names only, never HTML: each is rendered by its function in `tags`. Not nested.
 */
export function Rich({
  text,
  values,
  tags,
  context,
}: {
  text: string;
  values?: Values;
  tags: Readonly<Record<string, (children: string) => ReactNode>>;
  context?: string;
}) {
  // Tags are read from the text before its values go in, so a value can't add one.
  return (
    render(t(text, undefined, context), values, tags) ??
    render(text, values, tags) ??
    null
  );
}

function render(
  text: string,
  values: Values = {},
  tags: Readonly<Record<string, (children: string) => ReactNode>>,
) {
  const put = (part: string) =>
    part.replace(/\{(\w+)\}/g, (whole, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : whole,
    );
  const parts: ReactNode[] = [];
  const used = new Set<string>();
  let at = 0;
  for (const match of text.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) {
    const tag = match[1];
    if (!Object.hasOwn(tags, tag)) return;
    used.add(tag);
    parts.push(put(text.slice(at, match.index)), tags[tag](put(match[2])));
    at = match.index + match[0].length;
  }
  // A translation that loses a link or emphasis falls back to the English.
  if (used.size !== Object.keys(tags).length) return;
  parts.push(put(text.slice(at)));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}
