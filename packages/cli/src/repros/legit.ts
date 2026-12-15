/**
 * Comandos de uso diario de una sesión de agente (los que reunió el QA de la historia #548): ninguno
 * debe negarse con `git_hook: enforce`. `cases.ts` los suma como falsos positivos y los tests del guard
 * los recorren sin ejecutar nada.
 */
export const LEGIT_COMMANDS: readonly string[] = [
 'git status','git log --oneline -5','git diff --stat','git add -A','git add packages/cli/src/x.ts',
 'git commit -m "feat: algo"',
 'git commit -m "$(cat <<\'EOF\'\nfeat: x (con paréntesis)\n\nCuerpo con git push y .git/hooks\nEOF\n)"',
 'git stash push -u -m "tag"','git fetch origin','git push origin HEAD','git push -u origin feat/x','git worktree add .claude/worktrees/x -b feat/x',
 'gh pr create --title "t" --body "menciona .git/ y git commit"',
 'gh pr create --title "t" --body "$(cat <<\'EOF\'\nusa .git/hooks y git commit -m x\nEOF\n)"',
 'cat .git/HEAD','ls .git','ls -la .git/hooks','cat .git/config','grep -r x .git/refs','pnpm test','pnpm --filter @nigav/sdlc build','npm run lint','node scripts/x.mjs',
 'git rebase origin/main','git merge origin/main','git branch -a','git checkout -b feat/y','git switch main','git config --get core.hooksPath','git config user.name',
 'git rev-parse --git-dir','git rev-parse --show-toplevel','cd packages/cli && pnpm test','git -C ../x status','echo "git commit" | wc -c','cp -r .git /tmp/bk',
 'git show HEAD:README.md > /tmp/x','git diff > /tmp/p.diff','find . -name "*.ts" -not -path "./node_modules/*"','git ls-files | grep gitignore','echo x > .gitignore','cat .github/workflows/ci.yml',
 'git tag v1','git push origin --delete feat/x','git remote -v','git clean -n','git restore README.md','git reset --soft HEAD~1','git commit --amend --no-edit','git cherry-pick abc123',
 'ls $(git rev-parse --git-dir)','for f in *.ts; do echo $f; done','FOO=1 pnpm test','git log --format="%H %s" | head',
 'cd /tmp && git -C /repo status','sed -n 1,5p .git/HEAD','head -1 .git/HEAD','git worktree list','git worktree remove .claude/worktrees/x',

  // QA r2 de #548
  'echo $(git rev-parse --show-toplevel)',
  'ls "$(git rev-parse --show-toplevel)/packages"',
  'for f in *.ts; do wc -l "$f"; done',
  'npm run build',
  'pnpm -r test',
  'git log --format=%H | head',
  "cat <<'EOF' > file.md\n# titulo\nmenciona git commit y .git/hooks\nEOF",
  'gh pr view $(git branch --show-current)',
  'ls src/*.ts',
  "find . -name '*.ts' | xargs grep x",
  'pnpm test > /tmp/$name.log 2>&1',
  'cd "$(mktemp -d)" && pwd',
  'export PATH=$PATH:/opt/bin',
  "echo '{\"a\":1}' | jq $'.a | tostring'",
  'git commit -F msg.txt',
  'git add -A',
  'git commit -m "fix: x" && git push origin HEAD',
  'for f in $(git diff --name-only); do echo $f; done',
  'FILE=$(mktemp); echo hi > $FILE; cat $FILE',
  'gh pr create --title t --body-file body.md',
  // QA r3 de #548: copias, extracciones y borrados que no tocan .git
  'cp -R src/ dist/',
  'rsync -a build/ out/',
  'tar -xf x.tgz -C vendor/',
  "cd packages/cli && find . -name '*.log' -delete",
  'rm -rf node_modules',
  'cd packages/cli && rm -rf dist',
  'find node_modules -name "*.map" -delete',
];
