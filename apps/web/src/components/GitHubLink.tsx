import { ArrowUpRight, Github } from "lucide-react";

export const REPOSITORY = "https://github.com/Polylog-Labs/seal-mono-repo";

export function GitHubLink() {
  return (
    <a href={REPOSITORY} target="_blank" rel="noopener noreferrer">
      <Github size={15} aria-hidden="true" />
      {"GitHub"}
      <ArrowUpRight size={12} aria-hidden="true" />
    </a>
  );
}
