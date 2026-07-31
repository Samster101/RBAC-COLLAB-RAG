# Workspace Instructions

## Branch Workflow

When working in this repository, use a branch-only workflow unless the user explicitly says otherwise.

1. Do not make changes directly on `main`.
2. Create or switch to a dedicated working branch before editing code.
3. Keep `main` unchanged.
4. When the branch needs updates, fetch latest refs and merge `main` into the working branch, or rebase only if the user asks for that instead.
5. Resolve conflicts on the working branch without modifying `main` directly.
6. Leave the branch available for the user to inspect, continue, or merge later.
7. Do not push, merge into `main`, or rewrite history unless the user explicitly asks.

## Collaboration

- The user and assistant share the same workspace and both need access to the working branch.
- If a branch name is not provided, choose a clear descriptive name based on the task.
- If the workspace already contains unrelated changes, do not revert them.
