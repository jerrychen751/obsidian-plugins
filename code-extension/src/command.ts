export function getDefaultCommands(platform: NodeJS.Platform = typeof process !== "undefined" ? process.platform : "darwin"): Record<string, string> {
  const cpp = platform === "darwin"
    ? "clang++ -std=c++23 {file} -o {file}.out && {file}.out"
    : platform === "win32"
      ? "clang++ -std=c++20 {file} -o {file}.exe && {file}.exe"
      : "c++ -std=c++20 {file} -o {file}.out && {file}.out";
  const shellscript = platform === "darwin" ? "zsh {file}" : "bash {file}";
  return {
    python: "{python} -u {file}",
    javascript: "node {file}",
    typescript: "node --experimental-strip-types {file}",
    shellscript,
    cpp,
  };
}

// {file} becomes the temporary file that holds the block, {python} the interpreter chosen for the note.
export const DEFAULT_COMMANDS: Record<string, string> = getDefaultCommands();

// Substitutes {file} and {python} with shell parameters (POSIX) or delayed-expansion env vars (Windows) instead of interpolating paths into shell syntax.
export function substituteCommand(command: string, platform: NodeJS.Platform): string {
  const pattern = /"\{(file|python)\}([^"\s]*)"|'\{(file|python)\}([^'\s]*)'|\{(file|python)\}([A-Za-z0-9._-]*)/g;
  return command.replace(pattern, (_match, dq?: string, dqSuffix?: string, sq?: string, sqSuffix?: string, bare?: string, bareSuffix?: string) => {
    const name = dq ?? sq ?? bare;
    const suffix = dqSuffix ?? sqSuffix ?? bareSuffix ?? "";
    if (platform === "win32") return name === "file" ? `"!CE_FILE!${suffix}"` : `"!CE_PYTHON!${suffix}"`;
    const param = name === "file" ? "$1" : "$2";
    if (sq !== undefined) return suffix ? `"${param}"'${suffix}'` : `"${param}"`;
    return `"${param}${suffix}"`;
  });
}
