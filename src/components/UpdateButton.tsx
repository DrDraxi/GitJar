// "Update" in the tab bar, shown only when a newer GitJar is out.
import { installUpdate, useUpdate } from '../lib/updater';

export function UpdateButton() {
  const s = useUpdate();
  if (s.kind === 'available') {
    return (
      <button
        className="update-btn"
        onClick={() => void installUpdate()}
        title={`GitJar ${s.version} is available. Click to download it and restart.${s.notes ? '\n\n' + s.notes : ''}`}
      >
        Update to {s.version}
      </button>
    );
  }
  if (s.kind === 'downloading' || s.kind === 'installing') {
    const label = s.kind === 'installing' ? 'Restarting…' : s.percent === null ? 'Downloading…' : `Downloading ${s.percent}%`;
    return (
      <span className="update-btn busy" title={`Updating to GitJar ${s.version}`}>
        {s.kind === 'downloading' && s.percent !== null && <i style={{ width: `${s.percent}%` }} />}
        <span>{label}</span>
      </span>
    );
  }
  if (s.kind === 'error' && s.version) {
    return (
      <button className="update-btn failed" onClick={() => void installUpdate()} title={`The update failed: ${s.message}\nClick to try again.`}>
        Update failed, retry
      </button>
    );
  }
  return null;
}
