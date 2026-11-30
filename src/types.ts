export type ProviderKind = 'local' | 'github' | 'gitlab';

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
  webUrl?: string;
  /** Set when not all branches could be loaded (rate limits etc). */
  note?: string;
}

export interface RepoData {
  repo: RepoInfo;
  commits: Commit[];
}

export interface Provider {
  kind: ProviderKind;
  /** Key used for routing / recents */
  key: string;
  load(): Promise<RepoData>;
  getCommit(sha: string): Promise<CommitDetail>;
  getWorkingChanges?(): Promise<FileChange[]>;
  checkout?(ref: Ref): Promise<void>;
  action?(name: 'fetch' | 'pull' | 'push'): Promise<string>;
  commitUrl?(sha: string): string | undefined;
  branchUrl?(ref: Ref): string | undefined;
}
