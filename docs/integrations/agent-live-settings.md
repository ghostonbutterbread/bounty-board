# Agent live settings, OSC 52 copy, report bar in line

- Branch: `feat/board-agent-live-settings`; base `board-v1.1` at `3fb2575`; target `board-v1.1`.
- Ryu (2026-12-11): the Agent tab shows "Claude Code · Opus · Highest reasoning" but a running agent cannot change it ("auto mode is disabled by settings"); "just a couple buttons, click on those and modify them right then and there". "Copying from the agent terminal doesn't work from the web UI." "In the report bar the split/preview control is not in line; one of the buttons is a little too big."

## What changed for the user

- **Agent tab header and popover:** CLI, model, reasoning and permission mode are chips. Picking another value applies it to the running agent at once: the CLI restarts with `claude --continue` (same sandbox, files and conversation) and the new model, effort and mode. It asks first only when the agent is working (the current step stops) or when the choice is "No permission checks". A mode change also tells the agent its new approval rules. Going to a stricter mode after auto or bypass is refused with the Reset message (unchanged rule from the review). The chips are disabled while the change applies ("Restarting...") and for an exited agent.
- **Copy from the Agent tab and connect tabs:** Claude Code's full-screen view takes the mouse, selects text itself and copies with OSC 52, which the drawer ignored. The drawer now honours OSC 52 clipboard writes that come within 3 s of your own mouse or key action in that terminal (so output cannot set the clipboard by itself) and never answers a clipboard read; "Copied" flashes. Option+drag (Mac) or Shift+drag (elsewhere) still gives the browser's own selection.
- **Report bar:** Edit / Split / Preview is the same 32 px as Terminal, Agent and History and centred with them; the formatting toolbar sticks right under the bar, so no strip of it shows under the bar when scrolled.

## Evidence

- Real Claude Code 2.1.346 against the fake upstream (`test_terminal_agent_docker.test_09`): after a model and effort change the next request is `claude-opus-5`, carries the first turn ("Read ... task.md and follow it.") and has `output_config`/`thinking`; a change to auto rewrites the policy, the message reaches the model, no dialog; back to ask: `sandbox_reset_needed`.
- The real agent in the sandbox turns on modes 1000, 1002, 1003, 1004, 1006 (mouse), 1049 (alternate screen) and 2004; the binary copies with `ESC ]52;c;` ("Copied to clipboard via OSC 52").
- Tests: `tests/test_agent_controls.test_reconfigure_restarts_the_running_agent_with_continue`; browser `report-agent.synthetic` "live settings" (chips, no question while waiting, bypass asks, refused stricter mode, popover chips, OSC 52 within and outside the window); `report-nav.synthetic` bar alignment and toolbar position in light, dark and dusk.

## Known gaps

- A restart drops text typed into the agent's input but not sent, and a step in progress (the dialog says so).
- OSC 52 needs the browser to allow clipboard writes (secure context, focused page); Firefox and Safari were not driven.
- `field-sizing: content` (chips sized to their value) is Chromium-only; other browsers show fixed-width chips.
