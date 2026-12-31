// A check can fail because of this computer and not because of the code: a program that is gone, no
// network, a full disk. A model cannot repair that by writing code, so no round is spent on it. What the
// output says is only a suspicion: code can print the same words. It counts once the same check fails
// the same way on the code from before the work, where it had passed.

export const COMPUTER = 'computer problem';

const SIGNS: [sign: RegExp, name: string][] = [
  [/ENOSPC|no space left on device/i, 'disk full'],
  // cmd.exe in English and, with its letters often broken, in Turkish.
  [/^could not run .*ENOENT|is not recognized as an internal or external command|toplu i.{1,3} dosyas.{1,3} olarak tan.{1,3}nm.{1,3}yor|^(?:\S+: )*(?:line \d+: |\d+: )?[\w./@-]+: (?:command )?not found$/im, 'program not found'],
  [/Executable doesn't exist at|no browser could be started/i, 'the browser could not be started'],
  [/\b(?:(?:ENOTFOUND|EAI_AGAIN)(?: [\w.-]+)?|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ETIMEDOUT|ECONNRESET\b)/, 'no network, or it broke off'],
  [/\b(?:EMFILE|ENFILE|EBUSY)\b/, 'files are open in another program'],
  [/\bEADDRINUSE\b/, 'the port is taken'],
];

/** What on this computer the failed output points at, with the words that say so: two failures are the same only when these are. */
export function faultIn(output: string, exitCode: number): string | undefined {
  for (const [sign, name] of SIGNS) {
    const said = sign.exec(output)?.[0];
    if (said) return `${name} (${said.replace(/\s+/g, ' ').trim().slice(0, 100)})`;
  }
  return exitCode === 126 || exitCode === 127 ? `program not found (exit ${exitCode})` : undefined; // the shell's own codes
}
