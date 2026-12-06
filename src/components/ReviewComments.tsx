// Pull request review pieces: line comment threads and the comment box shown
// inside a diff, and the review state chips used in the detail panel.
import { useState } from 'react';
import type { DraftComment, PullReview, ReviewState, ReviewThread } from '../lib/pulls';
import type { LineReview } from './DiffView';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { IconCheck, IconClose, IconComment, IconTrash } from './icons';

export const REVIEW_STATE: Record<ReviewState, { label: string; cls: string }> = {
  approved: { label: 'Approved', cls: 'ok' },
  changes_requested: { label: 'Changes requested', cls: 'bad' },
  commented: { label: 'Commented', cls: 'muted' },
  dismissed: { label: 'Dismissed', cls: 'muted' },
  pending: { label: 'Pending', cls: 'muted' },
};

export function ReviewStateChip({ state }: { state: ReviewState }) {
  const s = REVIEW_STATE[state];
  return (
    <span className={'review-chip ' + s.cls}>
      {state === 'approved' ? <IconCheck size={11} /> : state === 'changes_requested' ? <IconClose size={11} /> : <IconComment size={11} />}
      {s.label}
    </span>
  );
}

/**
 * Where each reviewer stands: their latest approve / request changes (a later
 * plain comment doesn't undo it), or just "commented".
 */
export function reviewerVerdicts(reviews: PullReview[]): PullReview[] {
  const by = new Map<string, PullReview>();
  for (const r of [...reviews].sort((a, b) => a.date - b.date)) {
    const had = by.get(r.author);
    if (!had || r.state !== 'commented' || had.state === 'commented') by.set(r.author, r);
  }
  return [...by.values()].sort((a, b) => b.date - a.date);
}

function Composer({ placeholder, busy, initial = '', actions, onCancel, autoFocus = true }: {
  placeholder: string;
  busy: boolean;
  initial?: string;
  autoFocus?: boolean;
  onCancel?: () => void;
  actions: { label: string; primary?: boolean; run: (body: string) => void; title?: string }[];
}) {
  const [text, setText] = useState(initial);
  const body = text.trim();
  return (
    <div className="line-composer">
      <textarea
        autoFocus={autoFocus}
        rows={3}
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onCancel?.();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && body) {
            e.preventDefault();
            actions.find((a) => a.primary)?.run(body);
          }
        }}
      />
      <div className="line-composer-actions">
        {onCancel && <button className="btn small ghost" onClick={onCancel}>Cancel</button>}
        {actions.map((a) => (
          <button key={a.label} className={'btn small' + (a.primary ? ' primary' : '')} disabled={busy || !body} title={a.title} onClick={() => a.run(body)}>
            {a.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The box under a diff line for a new comment. */
export function LineComposer({ review, where, onCancel, onDraft, onNow }: {
  review: LineReview;
  where: string;
  onCancel: () => void;
  onDraft: (body: string) => void;
  onNow: (body: string) => void;
}) {
  return (
    <div className="line-thread composing">
      <Composer
        placeholder={`Comment on ${where}`}
        busy={review.busy}
        onCancel={onCancel}
        actions={[
          { label: 'Add single comment', run: onNow, title: 'Post it now, on its own' },
          { label: review.drafts.length ? 'Add to review' : 'Start a review', primary: true, run: onDraft, title: 'Keep it with the review, sent when you submit (Ctrl+Enter)' },
        ]}
      />
    </div>
  );
}

/** A line comment waiting to go out with the review. */
export function DraftBox({ draft, review }: { draft: DraftComment; review: LineReview }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <div className="line-thread draft">
        <Composer
          placeholder="Comment"
          busy={false}
          initial={draft.body}
          onCancel={() => setEditing(false)}
          actions={[{ label: 'Save', primary: true, run: (body) => { review.removeDraft(draft); review.addDraft({ ...draft, body }); setEditing(false); } }]}
        />
      </div>
    );
  }
  return (
    <div className="line-thread draft">
      <div className="line-comment">
        <div className="pr-comment-head">
          <span className="review-chip pending">Pending</span>
          <span className="muted small">sent with your review</span>
          <span className="line-comment-tools">
            <button className="link-btn" onClick={() => setEditing(true)}>Edit</button>
            <button className="icon-btn" title="Remove" onClick={() => review.removeDraft(draft)}><IconTrash size={13} /></button>
          </span>
        </div>
        <pre className="detail-body">{draft.body}</pre>
      </div>
    </div>
  );
}

/** A thread of comments on a line, with a reply box. */
export function ReviewThreadBox({ thread, review, outdated }: { thread: ReviewThread; review: LineReview; outdated?: boolean }) {
  const [replying, setReplying] = useState(false);
  const [open, setOpen] = useState(!thread.resolved);
  return (
    <div className={'line-thread' + (thread.resolved ? ' resolved' : '') + (outdated ? ' outdated' : '')}>
      {(outdated || thread.resolved) && (
        <button className="line-thread-bar" onClick={() => setOpen((o) => !o)}>
          {outdated && <span className="review-chip muted">Outdated</span>}
          {thread.resolved && <span className="review-chip muted">Resolved</span>}
          <span className="muted small">
            {outdated ? `${thread.side === 'LEFT' ? 'old ' : ''}line ${thread.originalLine} · ` : ''}
            {thread.comments.length} comment{thread.comments.length === 1 ? '' : 's'}
          </span>
          <span className="muted small line-thread-toggle">{open ? 'Hide' : 'Show'}</span>
        </button>
      )}
      {open && (
        <>
          {outdated && thread.hunk && <pre className="line-thread-hunk">{thread.hunk.split('\n').slice(-4).join('\n')}</pre>}
          {thread.comments.map((c) => (
            <div key={c.id} className="line-comment">
              <div className="pr-comment-head">
                <Avatar name={c.author} url={c.avatarUrl} size={16} />
                <b>{c.author}</b>
                <span className="muted small" title={fullDate(c.date)}>{timeAgo(c.date)}</span>
              </div>
              <pre className="detail-body">{c.body}</pre>
            </div>
          ))}
          {!review.readOnly &&
            (replying ? (
              <Composer
                placeholder="Reply"
                busy={review.busy}
                onCancel={() => setReplying(false)}
                actions={[{ label: 'Reply', primary: true, run: async (body) => { if (await review.reply(thread, body)) setReplying(false); } }]}
              />
            ) : (
              <button className="line-reply" onClick={() => setReplying(true)}>Reply…</button>
            ))}
        </>
      )}
    </div>
  );
}
