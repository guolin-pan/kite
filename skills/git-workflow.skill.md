# Git Workflow

A step-by-step skill for common Git operations. Use `/skill:git-workflow` when you need help with branching, committing, merging, or resolving conflicts.

---

## Procedures

### Create a Feature Branch

```bash
# 1. Ensure you're on the latest main
git checkout main && git pull origin main

# 2. Create and switch to a new branch
git checkout -b feature/<short-description>
```

### Commit Changes

```bash
# Stage specific files
git add <file1> <file2>

# Or stage all changes
git add -A

# Commit with a conventional commit message
git commit -m "<type>(<scope>): <short description>"
```

**Commit types**: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`

### Push & Create PR

```bash
# Push the branch
git push -u origin feature/<short-description>

# Create PR via GitHub CLI (if available)
gh pr create --title "<title>" --body "<description>"
```

### Resolve Merge Conflicts

1. Pull the latest target branch:
   ```bash
   git fetch origin main && git merge origin/main
   ```
2. Open conflicted files — look for `<<<<<<<`, `=======`, `>>>>>>>` markers.
3. Edit each conflict to keep the correct code.
4. Stage resolved files and commit:
   ```bash
   git add <resolved-files>
   git commit -m "fix: resolve merge conflicts with main"
   ```

### Undo Last Commit (Keep Changes)

```bash
git reset --soft HEAD~1
```

---

## Tips

- Always pull before starting new work.
- Keep commits small and focused — one logical change per commit.
- Write descriptive commit messages in imperative mood ("Add feature" not "Added feature").
- Use `git stash` to temporarily save work-in-progress before switching branches.
