export type ProviderKind = 'local' | 'github' | 'gitlab' | 'gitea';

export interface Ref {
  kind: 'local' | 'remote' | 'tag';
  name: string;
  sha: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  gone?: boolean;
  isHead?: boolean;
  isDefault?: boolean;
  date?: number;
}

export interface Commit {
  sha: string;
  parents: string[];
  author: string;
  email?: string;
  date: number;
  subject: string;
  avatarUrl?: string;
}

export interface FileChange {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked';
  additions: number;
  deletions: number;
  binary?: boolean;
  /** Set when the path is a submodule; the change moves its commit pointer. */
  submodule?: { from?: string; to?: string; dirty?: boolean };
  /** Unified diff hunks (starting at the first @@ line). */
  patch?: string;
  /** The `diff --git` header lines before the first hunk (local repos; used to build partial patches). */
  header?: string;
  truncated?: boolean;
}

export interface CommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email?: string;
  date: number;
  committer?: string;
  committerDate?: number;
  message: string;
  avatarUrl?: string;
  files: FileChange[];
  webUrl?: string;
}

export interface Submodule {
  /** Path inside the repo, with forward slashes. */
  path: string;
  name: string;
  url?: string;
  branch?: string;
  /** Commit the repo records for the submodule. */
  sha: string;
  /** Commit checked out in the submodule folder (local repos). */
  headSha?: string;
  state: 'clean' | 'uninitialized' | 'moved' | 'dirty' | 'conflict';
}

export interface SubmoduleLog {
  added: Commit[];
  removed: Commit[];
  missing?: string;
}

export interface RepoInfo {
  kind: ProviderKind;
  /** Short display name, e.g. "react" */
  name: string;
  /** Full identity, e.g. "facebook/react" or a folder path */
  fullName: string;
  head?: { branch: string | null; sha: string | null };
  defaultBranch?: string;
  refs: Ref[];
  remotes?: { name: string; url: string }[];
  changes?: number;
  submodules?: Submodule[];
  webUrl?: string;
  /** Set when not all branches could be loaded (rate limits etc). */
  note?: string;
}

export interface RepoData {
  repo: RepoInfo;
  commits: Commit[];
}

/** What `git clone` needs for a remote repo. */
export interface CloneSource {
  /** https clone URL */
  url: string;
  /** SSH clone URL (uses the computer's SSH keys) */
  sshUrl?: string;
  /** Folder name for the clone */
  name: string;
  /** Authorization header value ('' for public repos) */
  auth: string;
}

/** A multi-step operation git is in the middle of. */
export interface OpState {
  kind: 'merge' | 'rebase' | 'cherry-pick' | 'revert';
  subject?: string;
  onto?: string;
  step?: [number, number];
  message?: string;
}

/** Uncommitted changes, split the way `git status` sees them. */
export interface WorkingCopy {
  staged: FileChange[];
  unstaged: FileChange[];
  conflicted: FileChange[];
  state?: OpState;
}

export interface Stash {
  /** stash@{n} */
  name: string;
  sha: string;
  date: number;
  message: string;
}

/** keep: move the branch but keep uncommitted changes (git reset --keep). */
export type ResetMode = 'soft' | 'mixed' | 'hard' | 'keep';

/** A commit an interactive rebase can rewrite. */
export interface PlanCommit {
  sha: string;
  subject: string;
  body: string;
  author: string;
  /** unix seconds */
  date: number;
  /** Already on a remote branch: rewriting it means a force-push. */
  pushed: boolean;
}

export interface RebasePlan {
  /** Commits from the one picked up to HEAD, oldest first. */
  commits: PlanCommit[];
  /** What they go on top of; missing when the repo's first commit is included. */
  base?: string;
  branch?: string;
}

export type RebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';

/** One line of the todo list, oldest first. */
export interface RebaseStep {
  action: RebaseAction;
  sha: string;
  /** reword: the new message (on a squash group's first commit, the combined commit's). */
  message?: string;
}

export interface HeadInfo {
  sha: string;
  message: string;
  pushed: boolean;
  /** The repo's first commit. */
  root: boolean;
  merge: boolean;
}

/** Where HEAD has been (git reflog), newest first. */
export interface ReflogEntry {
  sha: string;
  /** HEAD@{n} */
  selector: string;
  /** e.g. "commit: Fix x", "reset: moving to HEAD~1" */
  action: string;
  /** unix seconds, when HEAD moved */
  date: number;
  subject: string;
  /** No branch or tag reaches it any more. */
  lost: boolean;
}

/** Things only a repo on this computer can do (desktop app / `gitjar --serve`). */
export interface LocalOps {
  workingCopy(): Promise<WorkingCopy>;
  stage(paths?: string[]): Promise<void>;
  unstage(paths?: string[]): Promise<void>;
  /** worktreeOnly: drop unstaged edits only; else everything back to HEAD. */
  discard(paths: string[], worktreeOnly: boolean): Promise<void>;
  applyPatch(patch: string, opts: { cached: boolean; reverse: boolean }): Promise<void>;
  commit(message: string, amend: boolean): Promise<string>;
  lastMessage(): Promise<string>;
  resolve(paths: string[], how: 'ours' | 'theirs' | 'mark'): Promise<void>;
  ignore(path: string): Promise<string>;
  stashes(): Promise<Stash[]>;
  stashPush(opts: { message?: string; paths?: string[]; keepIndex?: boolean }): Promise<void>;
  stashApply(name: string): Promise<string>;
  stashPop(name: string): Promise<string>;
  stashDrop(name: string): Promise<void>;
  merge(rev: string, noFf?: boolean): Promise<string>;
  rebase(onto: string): Promise<string>;
  cherryPick(sha: string): Promise<string>;
  revert(sha: string): Promise<string>;
  op(action: 'continue' | 'abort' | 'skip'): Promise<string>;
  reset(sha: string, mode: ResetMode): Promise<void>;
  /** Commits from `from` to HEAD for the interactive rebase editor. */
  rebasePlan(from: string): Promise<RebasePlan>;
  /** Rewrite them: `steps` oldest first, every commit of the plan once. */
  rebaseInteractive(from: string, steps: RebaseStep[]): Promise<string>;
  headInfo(): Promise<HeadInfo>;
  /** Take back the last commit (changes stay staged); returns its message. */
  undoCommit(sha: string): Promise<string>;
  reflog(limit?: number): Promise<ReflogEntry[]>;
  checkoutCommit(sha: string): Promise<void>;
  createBranch(name: string, at: string, checkout: boolean): Promise<void>;
  deleteBranch(name: string, force: boolean): Promise<void>;
  renameBranch(from: string, to: string): Promise<void>;
  createTag(name: string, at: string): Promise<void>;
  /** Delete a local tag (git tag -d). */
  deleteTag(name: string): Promise<void>;
  /** Push one tag to a remote, or every tag when `name` is empty (git push --tags). */
  pushTag(remote: string, name: string, opId?: string): Promise<{ output: string; via?: string }>;
  /** Delete a tag on a remote (git push --delete). */
  deleteRemoteTag(remote: string, name: string, opId?: string): Promise<{ output: string; via?: string }>;
  /** A conflicted file's base / ours / theirs versions and the file on disk. */
  conflictVersions(file: string): Promise<ConflictFile>;
  /** Write the resolved text; mark: also stage it (resolved). */
  saveResolution(file: string, content: string, mark: boolean): Promise<void>;
  /** Put the original conflict markers back (with the base section). */
  restartConflict(file: string): Promise<void>;
  /** Open an external merge tool and wait for it to close. tool '' = git's merge.tool. */
  mergeTool(file: string, tool: string): Promise<{ output: string; resolved: boolean }>;
  /** Commit identity and signing, as this repo sets them and as inherited. */
  commitConfig(): Promise<CommitConfig>;
  setCommitConfig(set: Partial<Record<keyof CommitConfig, string>>): Promise<CommitConfig>;
  /** Authors and co-authors of recent commits, most active first. */
  people(): Promise<Person[]>;
  /** Open a repo file in its default app, or show it in the file manager. */
  openFile(path: string, reveal: boolean): Promise<void>;
  /** The index as a tree id, to undo a stage / unstage exactly. */
  indexSnapshot(): Promise<string>;
  indexRestore(tree: string): Promise<void>;
  /** Who last changed each line, at a commit or (no rev) as it is on disk. */
  blame(file: string, rev?: string): Promise<import('./lib/blame').BlameLine[]>;
  /** Commits that touched a file, newest first (follows renames). */
  fileHistory(file: string): Promise<Commit[]>;
  /** Every tracked file. */
  listFiles(): Promise<string[]>;
  /** Publish a local branch to a remote and track it (git push -u). */
  pushBranch(remote: string, branch: string): Promise<{ output: string; via?: string }>;
  /** A fetch that never shows a login prompt (background refresh). */
  fetchQuiet(): Promise<void>;
  /** Manage remotes: git remote add / remove / rename / set-url. */
  addRemote(name: string, url: string): Promise<void>;
  removeRemote(name: string): Promise<void>;
  renameRemote(from: string, to: string): Promise<void>;
  setRemoteUrl(name: string, url: string): Promise<void>;
  /** Open the repo (or one of its files) in the code editor picked in Settings. */
  openInEditor(file?: string): Promise<void>;
  /** Open a terminal in the repo folder. */
  openTerminal(): Promise<void>;
}

/** Two branches or commits side by side. */
export interface Comparison {
  base: string;
  head: string;
  mergeBase?: string;
  /** Commits on head that base doesn't have. */
  ahead: number;
  /** Commits on base that head doesn't have (unknown on some servers). */
  behind?: number;
  /** The `ahead` commits, newest first (may be fewer than `ahead`). */
  commits: Commit[];
  files: FileChange[];
  /** Not every file (or line) could be listed. */
  truncated?: boolean;
  /** Line-by-line changes aren't available, only the file names. */
  namesOnly?: boolean;
  webUrl?: string;
}

/** How Pull joins diverged history: '' = fast-forward only. */
export type PullMode = '' | 'merge' | 'rebase';

export interface Provider {
  kind: ProviderKind;
  /** Key used for routing / recents */
  key: string;
  load(): Promise<RepoData>;
  getCommit(sha: string): Promise<CommitDetail>;
  checkout?(ref: Ref): Promise<void>;
  /** `via` names the sign-in git used, when GitJar offered one. */
  /** `opId`: report live progress under this id (see lib/progress.ts). */
  /**
   * mode (pull): '' fast-forward only, 'merge' or 'rebase' when the branch has diverged.
   * force (push): --force-with-lease, refused unless the server's branch is still at `expect`.
   */
  action?(name: 'fetch' | 'pull' | 'push' | 'submodule-update', opts?: { opId?: string; mode?: PullMode; force?: boolean; expect?: string }): Promise<{ output: string; via?: string }>;
  /**
   * Delete a branch on the server. Local repos take a remote-tracking name
   * ("origin/feature") and push the delete; hosted repos take the branch name
   * and use the server's API. `via` names the sign-in that did it.
   */
  deleteRemoteBranch?(name: string): Promise<{ via?: string }>;
  /** Local repos: can each remote be pulled from and pushed to, and how to fix it if not. */
  /** quiet: a background check that must not pop up login windows. */
  checkAccess?(opts?: { quiet?: boolean }): Promise<import('./lib/remoteAccess').AccessReport[]>;
  /** Commits a submodule pointer change brings in (local repos). */
  submoduleLog?(sub: string, from?: string, to?: string): Promise<SubmoduleLog>;
  /** Route that opens a submodule as its own tab. */
  submoduleRoute?(sub: string): string | undefined;
  /**
   * Compare two branches / tags / commits. By default the files are diffed
   * from where the two split (what `head` changed, like a pull request);
   * `direct` diffs the two tips against each other (only where
   * `compareDirect` is set).
   */
  compare?(base: string, head: string, opts?: { direct?: boolean }): Promise<Comparison>;
  compareDirect?: boolean;
  commitUrl?(sha: string): string | undefined;
  branchUrl?(ref: Ref): string | undefined;
  /** Staging, commits, stashes, merge/rebase/cherry-pick… (local repos only). */
  local?: LocalOps;
  /** Remote repos: how to clone it, with the token that worked for loading it. */
  cloneSource?(): Promise<CloneSource>;
}

export interface ConflictSide {
  /** undefined: the file doesn't exist on this side (added or deleted). */
  text?: string;
  binary: boolean;
}

export interface ConflictFile {
  path: string;
  base: ConflictSide;
  ours: ConflictSide;
  theirs: ConflictSide;
  merged: ConflictSide;
  configuredTool?: string;
}

/** A git config value set in the repo itself, and what applies without it. */
export interface ConfigValue {
  local: string;
  inherited: string;
}

export interface CommitConfig {
  name: ConfigValue;
  email: ConfigValue;
  /** commit.gpgsign */
  sign: ConfigValue;
  /** gpg.format: openpgp | ssh | x509 */
  format: ConfigValue;
  /** user.signingkey */
  key: ConfigValue;
}

export interface Person {
  name: string;
  email: string;
  commits: number;
}
