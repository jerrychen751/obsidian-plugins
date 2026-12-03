// esbuild loads a .py file as its text.
declare module "*.py" {
  const text: string;
  export default text;
}
