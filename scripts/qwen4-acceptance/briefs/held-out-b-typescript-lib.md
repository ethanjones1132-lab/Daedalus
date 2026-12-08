Create a small dependency-free TypeScript library called `mini-md` in this empty workspace that converts a subset of Markdown to HTML.

- Export `render(markdown: string): string` from `src/index.ts`.
- Support: `#` to `###` headings, paragraphs separated by blank lines, `**bold**`, `*italic*`, inline `` `code` ``, unordered lists with `- `, and links `[text](url)`.
- Escape `<`, `>` and `&` in text so the output is safe HTML. A link whose URL starts with `javascript:` must be rendered as plain text, not as a link.
- Add a CLI entry `src/cli.ts` that reads a Markdown file path from its first argument and prints the HTML to stdout.
- Include a `package.json` with a `test` script and tests (Bun's test runner or Vitest) covering every supported element, the escaping rule and the `javascript:` rule. The test script must pass.

Tell me how to run the tests and the CLI when you are done.
