import type { FileChange } from '../types';

const LETTER: Record<FileChange['status'] | 'conflict', string> = {
  conflict: '!',
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
};

export function FileStatus({ status }: { status: FileChange['status'] | 'conflict' }) {
  return <span className={'fstatus ' + status} title={status}>{LETTER[status]}</span>;
}

export function FileList({ files, active, onOpen }: { files: FileChange[]; active?: string; onOpen: (f: FileChange) => void }) {
  if (!files.length) return <div className="muted small pad">No file changes.</div>;
  return (
    <ul className="file-list">
      {files.map((f) => {
        const slash = f.path.lastIndexOf('/');
        return (
          <li key={f.path + (f.oldPath ?? '')}>
            <button className={'file-row' + (active === f.path ? ' active' : '')} onClick={() => onOpen(f)} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
              <FileStatus status={f.status} />
              <span className="fname">
                <span className="name">{f.path.slice(slash + 1)}</span>
                {slash > 0 && <span className="dir">{f.path.slice(0, slash)}</span>}
              </span>
              {f.submodule && <span className="badge" title="Submodule: the commit it points to changed">submodule</span>}
              {(f.additions > 0 || f.deletions > 0) && (
                <span className="fstat">
                  {f.additions > 0 && <span className="add">+{f.additions}</span>}
                  {f.deletions > 0 && <span className="del">−{f.deletions}</span>}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
