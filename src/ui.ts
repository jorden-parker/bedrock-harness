const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: number, reset = 39) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[${reset}m` : s);
export const c = {
  dim: wrap(2, 22),
  bold: wrap(1, 22),
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  blue: wrap(34),
  magenta: wrap(35),
  cyan: wrap(36),
};
let atLineStart = true;
export const out = (s = "") => {
  if (s) atLineStart = s.endsWith("\n");
  return process.stdout.write(s);
};
export const line = (s = "") => {
  atLineStart = true;
  return process.stdout.write(s + "\n");
};
/** Start a new line if the cursor isn't already at the start of one. */
export const ensureNewline = () => {
  if (!atLineStart) line();
};
