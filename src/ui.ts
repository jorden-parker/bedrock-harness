const colorEnabled = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: number, reset = 39) => (text: string) => (colorEnabled ? `\x1b[${code}m${text}\x1b[${reset}m` : text);
export const color = {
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
export const print = (text = "") => {
  if (text) atLineStart = text.endsWith("\n");
  return process.stdout.write(text);
};
export const printLine = (text = "") => {
  atLineStart = true;
  return process.stdout.write(text + "\n");
};
export const ensureNewline = () => {
  if (!atLineStart) printLine();
};
