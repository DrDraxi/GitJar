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
  /** Folder name for the clone */
  name: string;
  /** Authorization header value ('' for public repos) */
  auth: string;
}

export interface Provider {
  kind: ProviderKind;
  /** Key used for routing / recents */
  key: string;
  load(): Promise<RepoData>;
  getCommit(sha: string): Promise<CommitDetail>;
  getWorkingChanges?(): Promise<FileChange[]>;
  checkout?(ref: Ref): Promise<void>;
  action?(name: 'fetch' | 'pull' | 'push' | 'submodule-update'): Promise<string>;
  /** Commits a submodule pointer change brings in (local repos). */
  submoduleLog?(sub: string, from?: string, to?: string): Promise<SubmoduleLog>;
  /** Route that opens a submodule as its own tab. */
  submoduleRoute?(sub: string): string | undefined;
  commitUrl?(sha: string): string | undefined;
  branchUrl?(ref: Ref): string | undefined;
  /** Remote repos: how to clone it, with the token that worked for loading it. */
  cloneSource?(): Promise<CloneSource>;
}
