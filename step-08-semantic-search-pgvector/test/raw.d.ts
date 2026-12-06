// Vite's ?raw imports: the tests read the sample policies (policies/*.md) as text.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
