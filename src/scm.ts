import { execFile } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import type { API, Change, GitExtension, Repository } from './gitTypes';

/** Indexed by the Git extension's Status enum. */
const STATUS: Array<[letter: string, label: string]> = [
  ['M', 'Index modified'],
  ['A', 'Index added'],
  ['D', 'Index deleted'],
  ['R', 'Index renamed'],
  ['C', 'Index copied'],
  ['M', 'Modified'],
  ['D', 'Deleted'],
  ['U', 'Untracked'],
  ['I', 'Ignored'],
  ['A', 'Intent to add'],
  ['R', 'Intent to rename'],
  ['T', 'Type changed'],
  ['!', 'Conflict: added by us'],
  ['!', 'Conflict: added by them'],
  ['!', 'Conflict: deleted by us'],
  ['!', 'Conflict: deleted by them'],
  ['!', 'Conflict: both added'],
  ['!', 'Conflict: both deleted'],
  ['!', 'Conflict: both modified'],
];
const UNTRACKED = 7;
const MAX_DIFF_CHARS = 300_000;

export type DiffGroup = 'staged' | 'changes' | 'merge';

/** Wraps the built-in Git extension API. */
export class ScmController implements vscode.Disposable {
  private api?: API;
  private error?: string = 'Git extension is loading';
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [this.emitter];
  private readonly repoListeners = new Map<string, vscode.Disposable>();

  readonly onDidChange = this.emitter.event;

  async init(): Promise<void> {
    try {
      const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
      if (!ext) {
        this.error = 'Built-in Git extension not found';
        return;
      }
      const exports = ext.isActive ? ext.exports : await ext.activate();
      if (!exports.enabled) {
        this.error = 'Git is disabled (git.enabled is false)';
        return;
      }
      const api = exports.getAPI(1);
      this.api = api;
      this.error = undefined;
      this.disposables.push(
        api.onDidOpenRepository((repo) => {
          this.watch(repo);
          this.changed();
        }),
        api.onDidCloseRepository((repo) => {
          this.repoListeners.get(repo.rootUri.toString())?.dispose();
          this.repoListeners.delete(repo.rootUri.toString());
          this.changed();
        }),
        api.onDidChangeState(() => this.changed()),
      );
      api.repositories.forEach((repo) => this.watch(repo));
    } catch (err) {
      this.error = `Git extension failed: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.changed();
    }
  }

  dispose(): void {
    this.repoListeners.forEach((d) => d.dispose());
    vscode.Disposable.from(...this.disposables).dispose();
  }

  snapshot() {
    return {
      error: this.error,
      repos: (this.api?.repositories ?? []).map((repo) => describe(repo)),
    };
  }

  async stage(root: string, paths: string[]): Promise<void> {
    await this.repo(root).add(requirePaths(paths));
  }

  async unstage(root: string, paths: string[]): Promise<void> {
    await this.repo(root).revert(requirePaths(paths));
  }

  async discard(root: string, paths: string[]): Promise<void> {
    await this.repo(root).clean(requirePaths(paths));
  }

  async commit(root: string, message: string, stageAll: boolean): Promise<void> {
    const repo = this.repo(root);
    const text = message.trim();
    if (!text) {
      throw new Error('Commit message is empty');
    }
    if (repo.state.indexChanges.length === 0) {
      if (!stageAll) {
        throw new Error('Nothing is staged');
      }
      const all = [...repo.state.workingTreeChanges, ...(repo.state.untrackedChanges ?? [])].map((c) => c.uri.fsPath);
      if (all.length === 0) {
        throw new Error('Nothing to commit');
      }
      await repo.add(all);
    }
    await repo.commit(text);
    if (repo.inputBox.value.trim() === text) {
      repo.inputBox.value = '';
    }
  }

  setMessage(root: string, message: string): void {
    this.repo(root).inputBox.value = message;
  }

  async fetch(root: string): Promise<void> {
    await this.repo(root).fetch();
  }

  async pull(root: string): Promise<void> {
    await this.repo(root).pull();
  }

  async push(root: string): Promise<void> {
    const repo = this.repo(root);
    const head = repo.state.HEAD;
    if (head?.upstream) {
      await repo.push();
      return;
    }
    if (!head?.name) {
      throw new Error('Cannot push a detached HEAD');
    }
    const remote = repo.state.remotes.find((r) => r.name === 'origin') ?? repo.state.remotes[0];
    if (!remote) {
      throw new Error('Repository has no remotes');
    }
    await repo.push(remote.name, head.name, true);
  }

  async branches(root: string): Promise<{ current?: string; local: string[] }> {
    const repo = this.repo(root);
    const local = await repo.getBranches({ remote: false });
    return {
      current: repo.state.HEAD?.name,
      local: local.map((b) => b.name).filter((n): n is string => !!n),
    };
  }

  async checkout(root: string, ref: string): Promise<void> {
    await this.repo(root).checkout(ref);
  }

  async createBranch(root: string, name: string): Promise<void> {
    if (!name.trim()) {
      throw new Error('Branch name is empty');
    }
    await this.repo(root).createBranch(name.trim(), true);
  }

  async diff(root: string, filePath: string, group: DiffGroup): Promise<string> {
    const repo = this.repo(root);
    const rel = path.relative(repo.rootUri.fsPath, filePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path is outside the repository');
    }
    const untracked = [...repo.state.workingTreeChanges, ...(repo.state.untrackedChanges ?? [])].some(
      (c) => c.status === UNTRACKED && c.uri.fsPath === filePath,
    );
    let args: string[];
    if (group === 'staged') {
      args = ['diff', '--no-color', '--cached', '--', rel];
    } else if (untracked) {
      // Git treats /dev/null as an empty file on every platform, Windows included (os.devNull is not).
      args = ['diff', '--no-color', '--no-index', '--', '/dev/null', rel];
    } else if (group === 'merge') {
      args = ['diff', '--no-color', 'HEAD', '--', rel];
    } else {
      args = ['diff', '--no-color', '--', rel];
    }
    const out = await runGit(this.api!.git.path, repo.rootUri.fsPath, args);
    if (!out) {
      return '(no textual changes)';
    }
    return out.length > MAX_DIFF_CHARS ? `${out.slice(0, MAX_DIFF_CHARS)}\n… diff truncated …` : out;
  }

  private repo(root: string): Repository {
    if (!this.api) {
      throw new Error(this.error ?? 'Git is not available');
    }
    const repo = this.api.repositories.find((r) => r.rootUri.fsPath === root);
    if (!repo) {
      throw new Error('Repository not found');
    }
    return repo;
  }

  private watch(repo: Repository): void {
    const key = repo.rootUri.toString();
    if (!this.repoListeners.has(key)) {
      this.repoListeners.set(key, repo.state.onDidChange(() => this.changed()));
    }
  }

  private changed(): void {
    this.emitter.fire();
  }
}

function describe(repo: Repository) {
  const root = repo.rootUri.fsPath;
  const head = repo.state.HEAD;
  const map = (c: Change) => ({
    path: c.uri.fsPath,
    // The web page splits folders on "/".
    rel: (path.relative(root, c.uri.fsPath) || path.basename(c.uri.fsPath)).split(path.sep).join('/'),
    status: STATUS[c.status]?.[0] ?? '?',
    label: STATUS[c.status]?.[1] ?? 'Unknown',
  });
  let branch = head?.name;
  if (!branch) {
    branch = head?.commit ? `${head.commit.slice(0, 8)} (detached)` : '(no branch)';
  }
  return {
    root,
    name: path.basename(root),
    branch,
    detached: !head?.name,
    ahead: head?.ahead ?? 0,
    behind: head?.behind ?? 0,
    upstream: head?.upstream ? `${head.upstream.remote}/${head.upstream.name}` : undefined,
    hasRemote: repo.state.remotes.length > 0,
    message: repo.inputBox.value,
    merge: repo.state.mergeChanges.map(map),
    staged: repo.state.indexChanges.map(map),
    changes: [...repo.state.workingTreeChanges, ...(repo.state.untrackedChanges ?? [])].map(map),
  };
}

function requirePaths(paths: string[]): string[] {
  if (paths.length === 0) {
    throw new Error('No files given');
  }
  return paths;
}

function runGit(git: string, cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(git, args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      // `git diff --no-index` exits with 1 when the files differ.
      if (err && (err as { code?: unknown }).code !== 1) {
        reject(new Error(stderr.trim() || err.message));
        return;
      }
      resolve(stdout);
    });
  });
}
