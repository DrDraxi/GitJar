import { useState } from 'react';
import type { CommitDetail, FileChange } from '../types';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { FileList } from './FileList';
import { IconCheck, IconCopy, IconExternal } from './icons';

function CopySha({ sha }: { sha: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="sha-chip"
      title="Copy full commit id"
      onClick={() => {
        navigator.clipboard?.writeText(sha);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {sha.slice(0, 10)}
      {done ? <IconCheck size={13} /> : <IconCopy size={13} />}
    </button>
  );
}

export function DetailPanel({
  detail, loading, error, activeFile, onOpenFile, onJump,
}: {
  detail: CommitDetail | null;
  loading: boolean;
  error: string | null;
  activeFile?: string;
  onOpenFile: (f: FileChange) => void;
  onJump: (sha: string) => void;
}) {
  if (error) return <aside className="detail"><div className="error-box">{error}</div></aside>;
  if (loading && !detail) {
    return (
      <aside className="detail">
        <div className="skeleton" style={{ width: '70%' }} />
        <div className="skeleton" style={{ width: '45%' }} />
        <div className="skeleton tall" />
      </aside>
    );
  }
  if (!detail) return <aside className="detail empty-detail"><p>Select a commit to see what changed.</p></aside>;

  const [subject, ...bodyLines] = detail.message.split('\n');
  const body = bodyLines.join('\n').trim();
  const adds = detail.files.reduce((n, f) => n + f.additions, 0);
  const dels = detail.files.reduce((n, f) => n + f.deletions, 0);

  return (
    <aside className="detail">
      <div className="detail-top">
        <CopySha sha={detail.sha} />
        {detail.webUrl && (
          <a className="icon-btn" href={detail.webUrl} target="_blank" rel="noreferrer" title="Open on the web"><IconExternal /></a>
        )}
      </div>
      <h2 className="detail-subject">{subject}</h2>
      {body && <pre className="detail-body">{body}</pre>}
      <div className="detail-author">
        <Avatar name={detail.author} url={detail.avatarUrl} size={30} />
        <div>
          <div className="who">{detail.author}</div>
          <div className="muted small" title={fullDate(detail.date)}>authored {timeAgo(detail.date)}{detail.email ? ` · ${detail.email}` : ''}</div>
          {detail.committer && detail.committer !== detail.author && (
            <div className="muted small">committed by {detail.committer}</div>
          )}
        </div>
      </div>
      {detail.parents.length > 0 && (
        <div className="parents">
          <span className="muted small">{detail.parents.length > 1 ? 'Parents' : 'Parent'}</span>
          {detail.parents.map((p) => (
            <button key={p} className="link-btn mono" onClick={() => onJump(p)}>{p.slice(0, 7)}</button>
          ))}
        </div>
      )}
      <div className="files-head">
        <span>{detail.files.length} file{detail.files.length === 1 ? '' : 's'} changed</span>
        <span className="fstat"><span className="add">+{adds}</span><span className="del">−{dels}</span></span>
      </div>
      {detail.parents.length > 1 && <div className="muted small pad-x">Showing changes against the first parent.</div>}
      <FileList files={detail.files} active={activeFile} onOpen={onOpenFile} />
    </aside>
  );
}

export function WipPanel({ files, loading, error, activeFile, onOpenFile }: {
  files: FileChange[] | null; loading: boolean; error: string | null; activeFile?: string; onOpenFile: (f: FileChange) => void;
}) {
  return (
    <aside className="detail">
      <h2 className="detail-subject">Uncommitted changes</h2>
      <p className="muted small">Everything in your working folder that differs from the checked-out commit, staged or not.</p>
      {error && <div className="error-box">{error}</div>}
      {loading && !files ? <div className="skeleton tall" /> : files && <FileList files={files} active={activeFile} onOpen={onOpenFile} />}
    </aside>
  );
}
