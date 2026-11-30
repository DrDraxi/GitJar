import { useState } from 'react';
import { hashHue, initials } from '../lib/format';

export function Avatar({ name, url, size = 20 }: { name: string; url?: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  const style = { width: size, height: size, fontSize: Math.max(8, size * 0.42) };
  if (url && !broken) {
    return <img className="avatar" src={url} alt="" style={style} onError={() => setBroken(true)} loading="lazy" />;
  }
  const hue = hashHue(name);
  return (
    <span className="avatar" style={{ ...style, background: `hsl(${hue} 45% 32%)`, color: `hsl(${hue} 80% 85%)` }} title={name}>
      {initials(name)}
    </span>
  );
}
