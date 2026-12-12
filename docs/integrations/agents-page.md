# Agents page and saved conversations

- Branch: `feat/board-agents-page`; base `feat/board-agent-live-settings` at `d002f1a` (itself on `board-v1.1` `3fb2575`); target `board-v1.1`. Both ship together with one restart (Ryu's choice).
- Ryu (2026-12-11): "upon restart, save agents, so if we restart the dashboard our agent sessions still persist"; "a way to clear out all of our agents, maybe in settings"; "click Agents and clean up agents there too; maybe edit the name". Choices: keep conversations (not keep processes running), one page for sandbox and Herdr agents, Clean up only for sandbox agents.

## What changed for the user

- **Saved conversations.** Each report's agent conversation is kept on Hoster (outside the sandbox) with its settings and task. A restart, Stop, the agent's own exit or a sandbox Reset no longer loses it: the Agent popover shows "Saved conversation" with model, reasoning and mode chips, **Resume** (`claude --continue`, the same conversation) and **Clean up**. A new task still starts a fresh conversation.
- **Start over.** After an auto or dangerous-mode run, a stricter run is refused (the saved conversation could hold memory files that run planted); the refusal now offers **Start over** (stop, clear the saved conversation, reset the sandbox).
- **Agents page** (sidebar "Agents", `#/agents`): report agents (running, waiting, exited, stopped/saved) with an editable name, the report link, status, model/reasoning/mode chips (a running agent restarts with them; a stopped one resumes with them), **Open** (the report on its Agent tab), **Resume**, **Stop**, **Clean up**, and **Clean up all**. Agents on Hoster (Herdr): an editable Board name, kind, status and pane; never stopped or removed from here. Refreshes every 5 s while visible.
- **Settings > Terminal > Agent:** "Report agents: Open Agents / Clean up all".
- The Agent tab is labelled with the agent's name ("Agent · SQLi helper").
- Fix found on the way: closing an Agent tab while its agent was printing could throw in xterm ("reading 'dimensions'"); terminals are now disposed after their write queue drains.

## Evidence

- Real Claude Code 2.1.346, fake upstream (`test_terminal_agent_docker.test_10`): a new service on the same state dirs removes the old sandboxes; the saved conversation is listed as stopped with its name; Resume starts the real binary with `--continue` in a new sandbox; the next model request is `claude-opus-5` and carries the turn from before the restart. Docker suite 11/11.
- `tests/test_agent_controls.py`: saved conversation, resume (settings, mode message), list, rename (validation), forget, clean up all, a new hub keeps the store, the mount and HOME link; Start over semantics. `tests/test_terminal_connect.py`: Herdr names (0600 file, kept across hubs, validation).
- Browser `report-agent.synthetic` "agents page": rename, Herdr names, stop to saved, resume with another model, Open on the Agent tab (named), popover resume, clean up, Settings clean up all.

## Known gaps

- A step in progress when the service restarts is lost (only the conversation is kept); the Terminal shell restarts too.
- Herdr agents cannot be opened from the Agents page (a connect tab needs a report); connect from a report's Agent button.
- Saved conversations are kept until Clean up; nothing expires them. Each is a few KiB to a few MiB of transcript.
