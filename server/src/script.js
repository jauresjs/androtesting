// The same rules as the phone's TestScript.kt. Keep the two in step: checking here tells the
// developer about a typo at once, instead of after a phone has picked the test up.

const MAX_STEPS = 200;
const MAX_WAIT_SECONDS = 60;
const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
const re = (body) => new RegExp(`^${body}$`, 'i');

const PLAIN = [re('open app'), re('screenshot')];
const TYPE = re(`type ${QUOTED} into ${QUOTED}`);
const TAP = re(`tap ${QUOTED}`);
const CHECK = re(`check ${QUOTED} is (?:not )?visible`);
const WAIT = re('wait (\\d{1,4}) seconds?');

/** Returns null if the script is fine, else a message naming the line. */
export function scriptError(text) {
  const steps = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)
    .map((raw, i) => ({ line: i + 1, source: raw.trim().replace(/^-/, '').trim() }))
    .filter((s) => s.source && !s.source.startsWith('#'));
  for (const s of steps) {
    const problem = lineError(s.source);
    if (problem) return `Line ${s.line}: ${problem}`;
  }
  if (!steps.length) return 'The script has no steps.';
  if (steps.length > MAX_STEPS) return `The script has ${steps.length} steps; the limit is ${MAX_STEPS}.`;
  if (!PLAIN[0].test(steps[0].source)) return `Line ${steps[0].line}: the first step must be: open app`;
  return null;
}

function lineError(s) {
  if (PLAIN.some((p) => p.test(s))) return null;
  const target = (TYPE.exec(s)?.[2]) ?? (TAP.exec(s)?.[1]) ?? (CHECK.exec(s)?.[1]);
  if (target !== undefined) return target.replace(/\\(.)/g, '$1').trim() ? null : 'the name in quotes is empty.';
  const wait = WAIT.exec(s);
  if (wait) return wait[1] >= 1 && wait[1] <= MAX_WAIT_SECONDS ? null : `wait must be 1 to ${MAX_WAIT_SECONDS} seconds.`;
  return `not a step I know: ${s}`;
}
