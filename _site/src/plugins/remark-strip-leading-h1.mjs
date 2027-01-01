/**
 * Every note in this repo starts with `# Title` right after frontmatter.
 * Starlight already renders frontmatter `title` as the page <h1>, so we strip
 * the leading H1 from markdown AST to avoid duplicate headings.
 */
export function remarkStripLeadingH1() {
  return (tree) => {
    if (!tree.children?.length) return;
    const first = tree.children[0];
    if (first.type === 'heading' && first.depth === 1) {
      tree.children.shift();
    }
  };
}
