# Agent Task Board

[![Tests](https://github.com/KristofferM1996/agent-task-board/actions/workflows/tests.yml/badge.svg)](https://github.com/KristofferM1996/agent-task-board/actions/workflows/tests.yml)

**A small task board that lets Claude Code, Codex and Antigravity work in the same Git repository without taking each other's tasks.**

It is one Node.js file with no dependencies.

## [See three agents share a project in your browser](https://kristofferm1996.github.io/agent-task-board/)

The page runs the same `work.mjs`, with files in memory and three pretend agents. Turn the board off to see what goes wrong without it.

![Claude gets a task, Antigravity is told to wait, and Codex has a question for the owner](docs/board.png)

*Real output from the board. The step where Codex takes task 003 and asks its question is left out.*

`Node.js` · `JavaScript` · `Git` · `Markdown` · `GitHub Actions`

## The problem

When several AI coding agents share a folder, two of them can pick the same task, edit the same files, or commit each other's half-finished work. This board gives each agent one task and one part of the project at a time.

## How it works

Each task is a Markdown file. The folder it is in shows its state: `todo`, `doing`, `blocked` or `done`.

- **One agent per task.** Changes to the board take a lock first, so two agents cannot claim the same task. An agent has one task at a time, and only that agent or the owner can close it.
- **One agent per area.** Every task names the folder it may change. A task is not handed out while another agent works in an overlapping folder, or while a parked task has unfinished changes there.
- **Checks before done.** The `check` script in the `package.json` of the area must pass before a task can be closed. If the area has none, the board runs the ones in the folders inside it and the closest one above it. If there are none at all, it says that nothing was checked.
- **Separate commits.** Closing a task commits only its own area and the board. If the commit fails, the task stays open.
- **Questions go to the owner.** An agent that needs a decision parks the task with a question and takes another one.
- **Tasks in order.** A task added with `--after 001` waits until task 001 is done.

The areas are agreed rules, not a sandbox. The board does not stop an agent from editing files outside its area.

## Try it

You need Node.js 22 or newer and Git. You can try the board itself without any AI tools.

```
git clone https://github.com/KristofferM1996/agent-task-board.git
cd agent-task-board
node tools/work.mjs add "Validate the import file" --area src/import
node tools/work.mjs add "Fix column names in import" --area src/import/columns
node tools/work.mjs add "Write the user guide" --area docs --for codex
node tools/work.mjs next --agent claude
node tools/work.mjs next --agent agy
```

Claude gets the first task. Antigravity gets nothing, because the second task is inside the folder Claude is working in, and the third is reserved for Codex:

```
001 -> tasks/doing/001-validate-the-import-file.md
No task is available for this agent.
```

If Codex then claims the third task and asks a question, `node tools/work.mjs status` shows:

```
NEEDS YOU
  003  Write the user guide  [docs] for codex
       Should the guide be in Norwegian or English? I recommend English.
       reply: node tools/work.mjs answer 003 "your answer"

IN PROGRESS (1)
  001  Validate the import file  [src/import] by claude

TO DO (1)
  002  Fix column names in import  [src/import/columns]

DONE: 0 of 3 (0%)
```

`status` also shows priorities, repeated attempts and how long each agent has worked. Run `node tools/work.mjs` to see all commands.

## Let agents work alone

`npm run claude`, `npm run codex` and `npm run agy` start the matching tool on up to five tasks. The tool must be installed and signed in.

**Read this first:** these commands run the agents unattended, in modes that approve many actions automatically. Use them only in a repository you trust, with work already committed. The exact flags are in `COMMANDS` in [`tools/work.mjs`](tools/work.mjs) and may change when the tools are updated.

A run stops when an agent fails to finish a task or gives it back. After two failed attempts, the task is parked for the owner.

Unfinished work is never committed. If the agent asks a question or stops, its changes stay in the folder, and the folder stays closed to other tasks. Ctrl+C stops the agent and gives the task back.

## Other agents and checks

The board knows Claude Code, Codex and Antigravity, and uses `npm run check`. You can change this in `tasks/config.json`:

```json
{
  "check": "pytest",
  "agents": { "claude-2": "claude", "aider": ["aider", "--message"] }
}
```

`check` is a command that runs in the project folder instead of `npm run check`. Each agent is either one more of a kind the board knows, or a command that gets the prompt as its last argument.

## A bug worth knowing about

In a test with five tasks finishing at the same time, the board sometimes failed with `ENOENT`. One process listed the task files, and another moved a file before the first had read it. My first fix was to skip files that had moved.

That treated the symptom. Later the same test failed on GitHub with `Bad header`, because one process read a file while another was halfway through writing it. The real cause was that some commands read the board without taking the lock. Now every command takes the lock before it reads.

## Tests

```
npm run check
```

The tests of the board cover racing agents, unique task numbers, overlapping areas, questions and answers, failing checks, failing commits, abandoned locks, and task files with mistakes. The unattended mode is tested with pretend agents that follow the prompt, crash, give up or run out of time. GitHub Actions runs the tests on Windows and Linux.

Other tests cover the web page. One plays the whole demo twice, once with the real program in a folder and once with the page's stand-ins for files and folders, and compares every answer. `npm run demo` shows the page on your own computer.

The tests do not start real AI agents, so the exact flags for each tool are only tried by hand.

## Where it comes from

I took this out of a private project, where Claude Code, Codex and Antigravity completed 11 tasks with it.

## Limits

- It works on one computer with one shared folder, not across machines.
- Task numbers have three digits, so a board holds up to 999 tasks.
- A lock is treated as abandoned after 30 seconds, if the process that took it is gone.
- Without Git, the board cannot see unfinished changes, so the folder of a parked task is open to others.

The code was written with AI coding agents. [MIT licence](LICENSE). The fonts have [their own licence](site/fonts/LICENSE).
