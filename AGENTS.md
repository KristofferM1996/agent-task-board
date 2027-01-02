# Rules for agents

Example rules file. Copy it into your own project together with `tools/work.mjs`, and adjust it. `<you>` is your name on the board, such as `claude`.

1. `node tools/work.mjs status` shows the board. `node tools/work.mjs next --agent <claude|codex|agy>` claims a task. You can have one task at a time.
2. Change files only inside the task's area. Another agent may be working in the rest of the project.
3. Run or open the result to check it. Say what you could not check.
4. `node tools/work.mjs done <id> "what you did and how you checked it" --agent <you>` runs the checks and commits.
5. If only the owner can decide, use `node tools/work.mjs block <id> "question" --agent <you>` and take another task. `release <id> "why" --agent <you>` gives a task back.

Commit only your own files. Never use `git add .`, `git stash`, `git reset --hard` or switch branches, since every agent shares this folder.

Only the owner may spend money, publish, contact anyone, create accounts, or change anything outside this folder.
