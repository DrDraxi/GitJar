// Turn a folder on this computer into a git repository (git init), with a
// branch name, an optional .gitignore and an optional first commit.
import { useEffect, useRef, useState } from 'react';
import { desktop } from '../lib/desktop';
import { initRepo, type InitResult } from '../providers/local';
import { IconFolder, IconPlus } from './icons';
import { refNameProblem } from './Menu';
import { routeFor } from './routes';

const IGNORES: Record<string, { label: string; text: string }> = {
  none: { label: 'None', text: '' },
  node: { label: 'Node / web', text: 'node_modules/\ndist/\nbuild/\n.env\n.env.*\n!.env.example\n*.log\n.DS_Store\nThumbs.db\n' },
  python: { label: 'Python', text: '__pycache__/\n*.py[cod]\n.venv/\nvenv/\n.env\n*.egg-info/\ndist/\nbuild/\n.pytest_cache/\n.DS_Store\n' },
  rust: { label: 'Rust', text: 'target/\n**/*.rs.bk\n.DS_Store\n' },
  dotnet: { label: '.NET / Visual Studio', text: '[Bb]in/\n[Oo]bj/\n.vs/\n*.user\n*.suo\n*.userprefs\n[Dd]ebug/\n[Rr]elease/\nTestResults/\npackages/\n*.nupkg\n' },
  unity: {
    label: 'Unity',
    text: '/[Ll]ibrary/\n/[Tt]emp/\n/[Oo]bj/\n/[Bb]uild/\n/[Bb]uilds/\n/[Ll]ogs/\n/[Uu]ser[Ss]ettings/\n/[Mm]emoryCaptures/\n/[Rr]ecordings/\n.vs/\n.idea/\n*.csproj\n*.sln\n*.user\n*.pidb\n*.booproj\n*.svd\n*.pdb\n*.mdb\n*.opendb\n*.VC.db\n*.apk\n*.aab\n*.unitypackage\ncrashlytics-build.properties\n.DS_Store\n',
  },
  java: { label: 'Java / Gradle', text: '.gradle/\nbuild/\nout/\ntarget/\n*.class\n.idea/\n*.iml\n.DS_Store\n' },
  go: { label: 'Go', text: '/bin/\n*.exe\n*.test\n*.out\nvendor/\n.DS_Store\n' },
};

export function InitRepoDialog({ initialFolder = '', onClose }: { initialFolder?: string; onClose: () => void }) {
  const [folder, setFolder] = useState(initialFolder);
  const [branch, setBranch] = useState('main');
  const [ignore, setIgnore] = useState('none');
  const [commit, setCommit] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<InitResult | null>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!initialFolder) folderRef.current?.focus();
  }, [initialFolder]);

  const b = branch.trim();
  const branchErr = b ? refNameProblem(b) : null;
  const ok = !!folder.trim() && !!b && !branchErr && !busy;

  async function browse() {
    const p = await desktop?.pickFolder('Folder to turn into a repository', folder || undefined);
    if (p) setFolder(p);
  }

  async function create() {
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const r = await initRepo({ folder: folder.trim(), branch: b, gitignore: IGNORES[ignore]?.text ?? '', commit });
      if (r.note) setDone(r);
      else {
        onClose();
        location.hash = routeFor.local(r.path);
      }
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <form
        className="modal dialog init-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Create a repository"
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <div className="modal-head"><h2><IconPlus size={16} /> Create a repository from a folder</h2></div>
        {done ? (
          <>
            <div className="dialog-body">
              The repository was created in <code>{done.path}</code>, but the first commit didn’t go through:
            </div>
            <div className="error-box">{done.note}</div>
            <div className="dialog-body muted small">You can commit from Uncommitted changes once that’s fixed.</div>
            <div className="dialog-actions">
              <button type="button" className="btn primary" onClick={() => { onClose(); location.hash = routeFor.local(done.path); }}>Open repository</button>
            </div>
          </>
        ) : (
          <>
            <div className="dialog-body">Starts version control in a folder on this computer (<code>git init</code>). The folder is created if it doesn’t exist yet. Use Publish afterwards to put it on GitHub, GitLab or Gitea.</div>
            <label className="dialog-field">
              <span>Folder</span>
              <div className="field-row">
                <input ref={folderRef} value={folder} placeholder="C:\Users\you\code\my-project" spellCheck={false} onChange={(e) => setFolder(e.target.value)} />
                {desktop && <button type="button" className="btn" onClick={browse}><IconFolder size={14} /> Choose…</button>}
              </div>
            </label>
            <div className="init-opts">
              <label className="dialog-field">
                <span>First branch</span>
                <input value={branch} onChange={(e) => setBranch(e.target.value)} spellCheck={false} />
                <span className="dialog-error">{branchErr}</span>
              </label>
              <label className="dialog-field">
                <span>.gitignore</span>
                <select className="pr-select" value={ignore} onChange={(e) => setIgnore(e.target.value)} title="Files git should leave out. Skipped if the folder already has a .gitignore.">
                  {Object.entries(IGNORES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                </select>
              </label>
            </div>
            <label className="check" title="git add -A, then git commit -m &quot;Initial commit&quot;">
              <input type="checkbox" checked={commit} onChange={(e) => setCommit(e.target.checked)} />
              <span>Commit what’s in the folder now as “Initial commit”</span>
            </label>
            {error && <div className="error-box">{error}</div>}
            <div className="dialog-actions">
              <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
              <button type="submit" className="btn primary" disabled={!ok}>
                {busy ? <><span className="loader tiny" /> Creating…</> : 'Create repository'}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
