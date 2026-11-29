// Subset of the built-in Git extension API (extensions/git/src/api/git.d.ts in the VS Code repo).
import { Event, Uri } from 'vscode';

export interface UpstreamRef {
  readonly remote: string;
  readonly name: string;
}

export interface Branch {
  readonly type: number;
  readonly name?: string;
  readonly commit?: string;
  readonly remote?: string;
  readonly upstream?: UpstreamRef;
  readonly ahead?: number;
  readonly behind?: number;
}

export interface Remote {
  readonly name: string;
  readonly fetchUrl?: string;
  readonly pushUrl?: string;
  readonly isReadOnly: boolean;
}

export interface Change {
  readonly uri: Uri;
  readonly originalUri: Uri;
  readonly renameUri: Uri | undefined;
  readonly status: number;
}

export interface RepositoryState {
  readonly HEAD: Branch | undefined;
  readonly remotes: Remote[];
  readonly mergeChanges: Change[];
  readonly indexChanges: Change[];
  readonly workingTreeChanges: Change[];
  /** Only populated when `git.untrackedChanges` is set to `separate`. */
  readonly untrackedChanges?: Change[];
  readonly onDidChange: Event<void>;
}

export interface InputBox {
  value: string;
}

export interface Repository {
  readonly rootUri: Uri;
  readonly inputBox: InputBox;
  readonly state: RepositoryState;
  add(paths: string[]): Promise<void>;
  /** Unstages the given paths (git reset HEAD -- paths). */
  revert(paths: string[]): Promise<void>;
  /** Discards changes: restores tracked files and deletes untracked ones. */
  clean(paths: string[]): Promise<void>;
  commit(message: string): Promise<void>;
  checkout(treeish: string): Promise<void>;
  createBranch(name: string, checkout: boolean, ref?: string): Promise<void>;
  getBranches(query: { remote?: boolean }): Promise<Branch[]>;
  fetch(): Promise<void>;
  pull(): Promise<void>;
  push(remoteName?: string, branchName?: string, setUpstream?: boolean): Promise<void>;
}

export interface API {
  readonly state: 'uninitialized' | 'initialized';
  readonly onDidChangeState: Event<'uninitialized' | 'initialized'>;
  readonly git: { readonly path: string };
  readonly repositories: Repository[];
  readonly onDidOpenRepository: Event<Repository>;
  readonly onDidCloseRepository: Event<Repository>;
}

export interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): API;
}
