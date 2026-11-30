// The one way Command Center puts a line into the supervisor's Claude Code
// prompt, for both status notices and report relays. tmux and the clock are
// injected, like the relay's deps, so the tests can script the screen.
//
// Why a bracketed paste and not `send-keys -l`: Claude Code's TUI treats a
// burst of typed characters as a paste, and an Enter that arrives in the same
// burst is swallowed with it. Reproduced against a scratch `claude` session
// (v2.1.280): a ~350-character line typed with `send-keys -l <text> ; send-keys
// Enter` stayed in the input box 5 times out of 5 (a 37-character line
// submitted every time), while `paste-buffer -p` plus Enter in one tmux call
// submitted 8 out of 8. pearl-speak.js gets away with typing because its Enter
// is a separate process, a few milliseconds behind.
//
// Callers check the screen first (an empty, framed chat prompt). This checks it
// again afterwards, because nothing in tmux says whether the TUI took the line.

import { inputBoxText } from "./pane.js";

// A line is one plain row: a newline would submit half of it, and an ESC could
// carry a bracketed-paste end marker. Claude Code shows a paste of up to 800
// characters in full and collapses 801 and more into a `[Pasted text #N]`
// placeholder (measured, 801 is the first length that collapses), which can no
// longer be compared with the line and cannot be told from a paste of the
// user's own. Keeping every line within the limit means a placeholder in the
// box is never ours, so it is never cleared. The longest line the server builds
// (a relay of a long title and message) is about 750.
export const MAX_LINE_CHARS = 800;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

// Waits between looks at the screen. Measured in the same scratch session: the
// pasted text is drawn within ~60ms and submitted by ~100ms, but the very first
// frame (~20ms) still shows an empty box, so the first look must not be earlier
// than this. About two seconds in total, then the line counts as stuck.
const SETTLE_WAITS_MS = [250, 250, 500, 500, 500];
const AFTER_CLEAR_WAIT_MS = 150;

const squash = (text) => text.replace(/\s+/g, "");

// Blocks the thread: the job poll that sends notices is synchronous, and every
// tmux call it makes already blocks the same way.
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function occurrences(flatPane, flatMessage) {
  return flatPane.split(flatMessage).length - 1;
}

// "stuck": our text is, exactly, all that is in the input box. "submitted": the
// box no longer holds it and the whole line is on screen more times than before
// the paste, so an earlier copy of the same line (or one that shares its opening
// words, like every relay) cannot confirm this one. "unclear": neither, e.g. the
// first frame has not been drawn, or the conversation has scrolled past it.
function classify(pane, flatMessage, baseline) {
  const boxText = inputBoxText(pane);
  if (boxText !== null && squash(boxText) === flatMessage) return "stuck";
  return occurrences(squash(pane), flatMessage) > baseline ? "submitted" : "unclear";
}

function look(flatMessage, baseline, { session, tmux }) {
  return classify(tmux(["capture-pane", "-t", session, "-p"]), flatMessage, baseline);
}

// Ctrl+C empties a non-empty input box (an empty one it only arms an exit, which
// is why this runs only after a look found our text there). Anything that is not
// exactly our text, such as a draft the user started in the meantime, is left
// alone, so a clear never removes more than was typed. Returns true when the
// look just before the clear shows the line was taken after all, so the caller
// does not report a submitted line as undelivered.
function clearOurText(flatMessage, baseline, deps) {
  if (look(flatMessage, baseline, deps) !== "stuck") return true;
  deps.log?.("supervisor input: the line stayed in the input box, so it was cleared and counts as not delivered");
  deps.tmux(["send-keys", "-t", deps.session, "C-c"]);
  deps.sleep(AFTER_CLEAR_WAIT_MS);
  if (look(flatMessage, baseline, deps) === "stuck") deps.log?.("supervisor input: could not clear the undelivered line");
  return false;
}

// Returns true once the TUI has taken the line, false when it was left in the
// input box (it is cleared again, so the caller may retry from an empty
// prompt). Throws when tmux fails or the line is not a plain single row.
export function deliverLine(message, deps) {
  const { session, tmux, sleep } = deps;
  if (typeof message !== "string" || message === "" || message.length > MAX_LINE_CHARS || CONTROL_CHARS.test(message)) {
    throw new Error(`a supervisor line must be one plain row of 1-${MAX_LINE_CHARS} characters`);
  }
  const flatMessage = squash(message);
  // Before anything is sent, so a failure here sends nothing.
  const baseline = occurrences(squash(tmux(["capture-pane", "-t", session, "-p"])), flatMessage);

  const buffer = `ccsupervisor-${process.pid}`;
  tmux(["load-buffer", "-b", buffer, "-"], { input: message });
  try {
    // One tmux invocation, so nothing can interleave between paste and submit.
    tmux(["paste-buffer", "-p", "-d", "-b", buffer, "-t", session, ";", "send-keys", "-t", session, "Enter"]);
  } catch (err) {
    // -d only deletes the buffer after a paste, and a paste that went through
    // before the Enter failed has left the line in the box.
    try {
      tmux(["delete-buffer", "-b", buffer]);
    } catch {
      // Already gone.
    }
    try {
      clearOurText(flatMessage, baseline, deps);
    } catch {
      // The session itself is probably what failed; the original error says so.
    }
    throw err;
  }

  let state = "unclear";
  for (const wait of SETTLE_WAITS_MS) {
    sleep(wait);
    try {
      state = look(flatMessage, baseline, deps);
    } catch (err) {
      // The line went in; only the check failed. Resending could double it.
      deps.log?.(`supervisor input: could not confirm delivery: ${err.message}`);
      return true;
    }
    if (state === "submitted") return true;
  }
  if (state !== "stuck") return true;

  return clearOurText(flatMessage, baseline, deps);
}
