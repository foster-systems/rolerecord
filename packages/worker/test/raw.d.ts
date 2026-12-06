// The Workers test runtime has no filesystem; fixtures and config files come in
// as text through Vite's `?raw` import.
declare module '*.md?raw' {
  const content: string;
  export default content;
}

declare module '*.jsonc?raw' {
  const content: string;
  export default content;
}

declare module '*.json?raw' {
  const content: string;
  export default content;
}
