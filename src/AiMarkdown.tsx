import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import { normalizeMathDelimiters } from "./chatMath";
import { evidenceSource } from "./lib/ai-context/evidence";
import type { EvidenceReference } from "./lib/ai-context/planner";
import "katex/dist/katex.min.css";

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  url?: string;
  data?: { hProperties: { "data-folio-page": string } };
}

// Transform only prose text, so page references never alter code, maths or links.
function remarkPageReferences({ sources, pages }: { sources?: EvidenceReference[]; pages: number }) {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children || ["link", "linkReference", "code", "inlineCode", "math", "inlineMath"].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) { visit(child); return [child]; }
        const parts: MarkdownNode[] = [];
        const pattern = sources ? /\[(S\d{1,3})\]/g : /\((?:p|pp|page|pages)\.?\s*(\d+)(?:[–-]\d+)?\)/gi;
        let last = 0;
        for (const match of child.value.matchAll(pattern)) {
          const source = sources && evidenceSource(sources, match[1], pages);
          const page = source?.page ?? (sources ? 0 : Number(match[1]));
          if (!Number.isSafeInteger(page) || page < 1 || page > pages) continue;
          if (match.index > last) parts.push({ type: "text", value: child.value.slice(last, match.index) });
          parts.push({ type: "link", url: "#folio-page-" + page, data: { hProperties: { "data-folio-page": String(page) } },
            children: [{ type: "text", value: source ? "[" + source.id + " · p. " + page + "]" : match[0] }] });
          last = match.index + match[0].length;
        }
        if (last < child.value.length) parts.push({ type: "text", value: child.value.slice(last) });
        return parts;
      });
    };
    visit(tree);
  };
}

export const AiMarkdown = memo(function AiMarkdown({ text, onPage, sources, pages = Number.MAX_SAFE_INTEGER }: {
  text: string; onPage: (n: number) => void; sources?: EvidenceReference[]; pages?: number;
}) {
  return (
    <ReactMarkdown
      skipHtml
      disallowedElements={["img"]}
      remarkPlugins={[[remarkMath, { singleDollarTextMath: false }], [remarkPageReferences, { sources, pages }], remarkBreaks]}
      rehypePlugins={[[rehypeKatex, { trust: false, strict: "ignore", maxExpand: 1000, maxSize: 20 }]]}
      components={{
        a: ({ node, children }) => {
          const page = Number(node?.properties["data-folio-page"]);
          return Number.isSafeInteger(page) && page > 0
            ? <button className="page-ref" onClick={() => onPage(page)} title={"Go to page " + page + (sources ? "" : " (unverified reference)")}>{children}</button>
            : <>{children}</>;
        },
      }}
    >
      {normalizeMathDelimiters(text)}
    </ReactMarkdown>
  );
});
