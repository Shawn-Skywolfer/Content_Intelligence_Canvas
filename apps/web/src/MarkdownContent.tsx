import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const PLUGINS = [remarkGfm];
export default function MarkdownContent({ children, onCitation }: { children: string; onCitation?: (index: number) => void }) {
  return <div className="markdown-content"><ReactMarkdown remarkPlugins={PLUGINS} components={{
    th: ({ children, style }) => <th scope="col" style={style}>{children}</th>,
    table: ({ children }) => <div className="markdown-table-scroll"><table>{children}</table></div>,
    a: ({ href, children }) => {
      const match = href?.match(/^#studio-citation-(\d+)$/);
      return match && onCitation
        ? <button type="button" className="studio-citation" onClick={() => onCitation(Number(match[1]))}>[{match[1]}]</button>
        : <a href={href} target={href?.startsWith("#") ? undefined : "_blank"} rel="noreferrer">{children}</a>;
    },
  }}>{children}</ReactMarkdown></div>;
}
